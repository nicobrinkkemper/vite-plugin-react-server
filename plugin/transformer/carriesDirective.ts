import { analyzeModule, hasDirectiveStatement } from "react-server-loader/directives";
import { hasLeadingDirective } from "./hasLeadingDirective.js";

/**
 * Whether a client package's module has a directive the transform acts on. It
 * must answer true wherever the transformer's own gate does, since a module
 * this rejects never reaches it.
 *
 * `hasLeadingDirective` alone is too strict for that: in dev, Vite prepends
 * code to a module (`import.meta.env = {…};`, the bindings of a pre-bundled
 * CommonJS import), so a published `"use client"` is no longer first. And an
 * exported function may carry its own `"use server"`. Only a module that
 * contains the words without starting with them is parsed; nearly all modules
 * of a package contain neither.
 */
export const carriesDirective = async (code: string): Promise<boolean> => {
  if (!code.includes("use client") && !code.includes("use server")) {
    return false;
  }
  if (hasLeadingDirective(code)) return true;
  try {
    const analysis = await analyzeModule(code);
    return (
      analysis.type !== "success" ||
      analysis.directiveInfo?.fileLevel != null ||
      hasDirectiveStatement(analysis.ast, "use server")
    );
  } catch {
    // Unparseable: the transformer decides, and reports it.
    return true;
  }
};
