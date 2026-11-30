// Redirect Electron in the key vault tests' Node process. safeStorage is a
// reversible stand-in: no OS key is involved.
const mockUrl = `data:text/javascript,${encodeURIComponent(`
  export const safeStorage = {
    isEncryptionAvailable() { return true; },
    encryptString(text) { return Buffer.from('enc:' + text, 'utf8'); },
    decryptString(buffer) {
      const text = buffer.toString('utf8');
      if (!text.startsWith('enc:')) throw new Error('not written by this stand-in');
      return text.slice(4);
    },
  };
  export default { safeStorage };
`)}`;

export function resolve(specifier, context, nextResolve) {
  if (specifier === 'electron') return { url: mockUrl, shortCircuit: true };
  return nextResolve(specifier, context);
}
