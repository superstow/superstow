/* @ts-self-types="./mondview_crypto.d.ts" */
import * as wasm from "./mondview_crypto_bg.wasm";
import { __wbg_set_wasm } from "./mondview_crypto_bg.js";

__wbg_set_wasm(wasm);
wasm.__wbindgen_start();
export {
    computePassphraseHash, decryptEnvelope, deriveContentKey, encryptEnvelope
} from "./mondview_crypto_bg.js";
