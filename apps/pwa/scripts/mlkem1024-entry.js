// Browser bundle entry for ML-KEM-1024 (public/mlkem1024.js), used by
// public/identity-key.js. Rebuild after bumping @noble/post-quantum:
//   bun run build:mlkem
import { ml_kem1024 } from "@noble/post-quantum/ml-kem.js";

globalThis.logicsrcMlKem1024 = Object.freeze({
  keygen: (seed) => ml_kem1024.keygen(seed),
  encapsulate: (publicKey) => ml_kem1024.encapsulate(publicKey),
  decapsulate: (cipherText, secretKey) => ml_kem1024.decapsulate(cipherText, secretKey)
});
