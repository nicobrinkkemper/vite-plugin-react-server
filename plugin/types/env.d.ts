declare global {
  interface ImportMetaEnv {
    readonly PUBLIC_ORIGIN: string;
    /** The flight file of a route, `build.rscOutputPath`. */
    readonly RSC_OUTPUT_PATH: string;
  }
}

export {};
