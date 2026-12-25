declare module "libheif-js/libheif-wasm/libheif-bundle.mjs" {
    /** Emscripten's module factory. The JavaScript classes it adds (`HeifDecoder`) are missing from the package's own types: `heic-wasm.ts` names what it uses. */
    const createLibheif: () => unknown;

    export default createLibheif;
}
