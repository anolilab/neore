/**
 * Whether a key press belongs to an input method. Safari fires the key that ends a composition after `compositionend`, when
 * `isComposing` is already false, and marks it with keyCode 229 instead.
 */
// eslint-disable-next-line no-restricted-syntax -- Safari reports that key as `Enter` or `Escape` too, so keyCode is the only signal
const isImeKey = (event: globalThis.KeyboardEvent): boolean => event.isComposing || event.keyCode === 229;

export default isImeKey;
