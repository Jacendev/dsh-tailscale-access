/**
 * Types shared by the Host half and the browser panel.
 *
 * Red line: status/tool views never carry the DSH launch
 * token; the clean access URL is always token-free. The sole exceptions are
 * the panel-only Taildrop-send and QR helpers, which materialize the token
 * URL transiently (temp file / SVG) without ever returning it as text; the
 * owner otherwise hands the token URL to the target device by hand, once.
 */
export {};
