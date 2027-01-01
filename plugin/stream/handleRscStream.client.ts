import type { HandleRscStreamFn } from "./handleRscStream.types.js";
import { PassThrough } from "node:stream";
import { createMessageChannels, createTransferList } from "./createMessageChannels.js";

import { DEFAULT_CONFIG } from "../config/defaults.js";
import { join } from "node:path";
import { toError } from "../error/toError.js";
import { logError } from "../error/logError.js";
import { isLoaderSignal } from "../router/loaderSignals.js";

/**
 * Client-side RSC stream handler using unified stream management
 *
 * Handle = calling createRscStream and handling errors
 * - panicThreshold
 * - verbose logging
 * - calling event handlers
 * - passing the correct options to createRscStream
 * - unified stream management with consistent error handling
 *
 * @param worker - The worker thread
 * @param message - The RSC render message
 * @returns A ReadableStream that yields RSC chunks
 */
export const handleRscStream: HandleRscStreamFn<"client"> =
  function _handleWorkerRscStream({ options, handlers }) {
    // Generate a unique request id to avoid conflicts with concurrent requests
    const requestId =
      options.id ??
      `${options.route}-${Date.now()}-${Math.random()
        .toString(36)
        .substring(2, 11)}`;

    // Create MessageChannels for two-port communication
    const { dataPort1, dataPort2, controlPort1, controlPort2 } = createMessageChannels();
    
    // Create a PassThrough stream that preserves Uint8Array data without mutation
    const rscStream = new PassThrough({ objectMode: false });
    const route = options.route;

    const worker = options.rscWorker || options.worker;
    if (!worker) {
      throw new Error("No worker provided");
    }

    // Track whether the worker has signaled the end of its control-message
    // stream so cleanup can be deferred until then. This prevents the data
    // stream's `null` end-signal from racing the worker's control-port
    // messages (e.g. an ERROR posted just before RSC_END) — closing
    // controlPort1 too early would silently drop those messages.
    let controlEndedReceived = false;
    // The data port's `null` signal is the only ordered end-of-stream
    // authority: it queues behind every data chunk on the same port. RSC_END
    // arrives on the control port, and cross-port delivery order is NOT
    // guaranteed — under load it can be processed while data chunks (notably
    // the in-band `$E` error frame after a render failure) are still queued
    // on the data port. Ending the stream from RSC_END truncates the response
    // to the leading chunks — a silent 200, the exact swallowed-error case
    // rsc-stream-error-surface guards against. RSC_END therefore never ends
    // the data stream; the only other terminal condition is worker death,
    // which errors a stream whose `null` never arrived (see the exit handler
    // below).
    let dataEndedReceived = false;
    const endDataStream = () => {
      dataEndedReceived = true;
      rscStream.end();
    };
    const cleanupPorts = () => {
      try {
        dataPort1.removeListener("message", dataMessageHandler);
        controlPort1.removeListener("message", controlMessageHandler);
        dataPort1.close();
        controlPort1.close();
      } catch {
        // Ignore cleanup errors
      }
    };

    // Set up control message handlers
    const controlMessageHandler = (message: any) => {
      if (options.verbose) {
        options.logger?.info(
          `[client] Received control message: ${message.type}`
        );
      }

      switch (message.type) {
        case "RSC_RENDER_START":
          if (options.verbose) {
            options.logger?.info(
              `[client] RSC render started for ${message.id}`
            );
          }
          break;
        case "RSC_END":
          if (options.verbose) {
            options.logger?.info(`[client] RSC render ended for ${message.id}`);
          }
          controlEndedReceived = true;
          // Do not end the data stream here — see the dataEndedReceived note
          // above. A worker that dies before posting `null` is handled by the
          // exit handler, not by RSC_END.
          break;
        case "ERROR": {
          const err = toError(message.error, message.errorInfo);
          // A loader redirect()/notFound() is control flow the caller must
          // answer (3xx/404 on the response), not a render failure to log.
          // Hand it to the caller's onError and end the (still-empty) data
          // stream so the pipe completes.
          if (isLoaderSignal(err)) {
            handlers?.onError?.(message.id ?? requestId, err);
            if (!dataEndedReceived) endDataStream();
            break;
          }
          // Always log: this is an RSC render error from the worker. Without
          // this log the failure surfaces only as an in-band RSC error frame
          // on the client, with nothing on the dev console.
          //
          // Log the FULL error (stack included) via logError, not just
          // err.message — the worker serializes the stack across the thread
          // boundary (serializeError → toError), so dev:ssr can surface the same
          // detail as dev:rsc (the main-thread runner). Previously only the
          // message was logged, so worker render failures looked stackless.
          err.message = `[client] RSC render error for ${message.id}: ${err.message}`;
          logError(err, options.logger);
          break;
        }
        default:
          if (options.verbose) {
            options.logger?.info(
              `[client] Unhandled control message: ${message.type}`
            );
          }
      }
    };

    controlPort1.on("message", controlMessageHandler);

    // Set up data message handlers - pass Uint8Array data without mutation
    const dataMessageHandler = (data: any) => {
      if (data === null) {
        // End of data stream signal - React Server Component rendering is complete
        if (options.verbose) {
          options.logger?.info(`[client] Received end signal via dataPort - completing stream`);
        }
        // Signal that the stream is complete so React can finish consuming
        endDataStream();
      } else if (data && data.type === 'ERROR') {
        // A loader redirect()/notFound() arrives on the DATA port so it is
        // ordered ahead of the null end-signal (the control-port ERROR copy
        // can lose that race and find the response already committed).
        // Answer via the caller's onError; the following null ends the
        // stream normally.
        const dataErr = toError(data.error);
        if (isLoaderSignal(dataErr)) {
          handlers?.onError?.(data.id ?? requestId, dataErr);
          return;
        }
        // Stream error via data port
        if (options.verbose) {
          options.logger?.error(
            `[client] RSC stream error via dataPort: ${data.error}`
          );
        }
        rscStream.destroy(new Error(data.error));
      } else if (data && data.type === "SHELL_ERROR") {
        // A dev-shell render went on without its page. On the data port, so
        // the caller knows before the payload ends.
        handlers?.onShellError?.(data.id ?? requestId, toError(data.error));
      } else if (Buffer.isBuffer(data) || data instanceof Uint8Array) {
        // RSC chunk data - pass through without mutation
        if (options.verbose) {
          options.logger?.info(
            `[client] Received RSC chunk via dataPort: ${data.length} bytes`
          );
        }
        // Write the Uint8Array directly without conversion - keep it as raw bytes.
        // A chunk can still arrive after the stream ended or was destroyed
        // (worker exit); dropping it beats ERR_STREAM_WRITE_AFTER_END tearing
        // down the response.
        if (!rscStream.writableEnded && !rscStream.destroyed) {
          rscStream.write(data);
        }
      } else {
        // Unknown data format - log and ignore
        if (options.verbose) {
          options.logger?.warn(
            `[client] Unknown data format via dataPort: ${typeof data}`
          );
        }
      }
    };

    dataPort1.on("message", dataMessageHandler);

    // A data port closing before the null is the same truncation as worker
    // death, but the worker can be perfectly alive (far port torn down, GC'd
    // channel) — without this the stream just hangs. Never a clean end.
    (dataPort1 as any).on?.("close", () => {
      if (!dataEndedReceived) {
        rscStream.destroy(
          new Error(
            `[client] RSC data port closed before end-of-stream (null) for ${requestId} — stream truncated`
          )
        );
      }
    });

    // Worker death is the only terminal condition besides the data port's
    // `null`: a dead worker can never complete the stream, and ending it
    // cleanly would serve a truncated payload as a success. Error it so the
    // failure is visible to the consumer. The listener is removed when the
    // stream closes — the worker outlives individual requests.
    const workerExitHandler = (code: number) => {
      if (!dataEndedReceived) {
        rscStream.destroy(
          new Error(
            `[client] RSC worker exited (code ${code}) before ending the stream for ${requestId}`
          )
        );
      }
    };
    (worker as any).once?.("exit", workerExitHandler);
    rscStream.on("close", () => {
      (worker as any).removeListener?.("exit", workerExitHandler);
    });

    // Send the render message to the worker with ports
    worker.postMessage({
      type: "INIT",
      id: requestId,
      dataPort: dataPort2,
      controlPort: controlPort2,
      options: {
        route: route,
        shell: options.shell,
        url: options.url || "",
        projectRoot: options.projectRoot || process.cwd(),
        moduleBasePath:
          options.moduleBasePath || DEFAULT_CONFIG.MODULE_BASE_PATH,
        moduleBaseURL: options.moduleBaseURL || DEFAULT_CONFIG.MODULE_BASE_URL,
        moduleRootPath:
          options.moduleRootPath ||
          join(
            options.projectRoot,
            options.build.outDir,
            options.build.server,
            options.moduleBasePath === "" ? "/" : ""
          ),
        cssFiles: options.cssFiles || new Map(),
        globalCss: options.globalCss || new Map(),
        manifest: options.manifest || {},
        serverPipeableStreamOptions: options.serverPipeableStreamOptions || {},
        clientPipeableStreamOptions: options.clientPipeableStreamOptions || {},
        verbose: options.verbose,
        panicThreshold: options.panicThreshold,
        pagePath: options.pagePath,
        propsPath: options.propsPath,
        rootPath: options.rootPath,
        htmlPath: options.htmlPath,
        // Nested layouts: the matched route's `route.tsx` chain (plain string
        // paths). Passed explicitly because the per-route array can't ride the
        // serialized userOptions (which only carries the resolver function,
        // stripped in serialization) the way routePatterns does.
        layouts: options.layouts,
        layoutExportName: options.layoutExportName,
        // Cloneable request stand-in (absolute url + method + headers) — the
        // worker rebuilds a Request for loader ctx.request in client-dev.
        serializedRequest: options.serializedRequest,
        pageExportName: options.pageExportName,
        propsExportName: options.propsExportName,
        rootExportName: options.rootExportName,
        htmlExportName: options.htmlExportName,
        moduleBase: options.moduleBase,
        publicOrigin: options.publicOrigin,
        rscTimeout: options.rscTimeout,
        htmlTimeout: options.htmlTimeout,
        fileWriteTimeout: options.fileWriteTimeout,
        workerShutdownTimeout: options.workerShutdownTimeout,
        rscWorkerPath: options.rscWorkerPath,
        htmlWorkerPath: options.htmlWorkerPath,
        css: options.css,
        build: options.build,
      },
    }, createTransferList(dataPort2, controlPort2)); // Transfer the ports properly

    // Convert Node.js Readable to Web ReadableStream with proper cleanup
    return new ReadableStream<Uint8Array>({
      start(controller) {
        rscStream.on("data", (chunk: Buffer) => {
          controller.enqueue(new Uint8Array(chunk));
        });

        rscStream.on("end", () => {
          controller.close();
          // The data stream is done, but worker control messages
          // (ERROR / RSC_END) may still be in flight on a separate channel.
          // If RSC_END has already been received we can clean up immediately;
          // otherwise we defer port closure to a later tick so any pending
          // control messages get a chance to deliver. Without this guard the
          // dataPort `null` signal races control messages and ERROR posts
          // are silently dropped.
          if (controlEndedReceived) {
            cleanupPorts();
          } else {
            setImmediate(() => {
              if (controlEndedReceived) {
                cleanupPorts();
              } else {
                // Worker never sent RSC_END (e.g. abnormal exit). Give the
                // event loop one more turn for any in-flight control
                // messages, then clean up.
                setImmediate(cleanupPorts);
              }
            });
          }
        });

        rscStream.on("error", (error) => {
          controller.error(error);
        });
      },
      cancel() {
        // Stream was cancelled by the consumer (e.g. browser disconnected).
        // Cleanup is OK here because the consumer no longer cares about
        // pending error messages.
        cleanupPorts();
        // Destroy the stream
        rscStream.destroy();
      },
    });
  };
