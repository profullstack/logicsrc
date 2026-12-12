import type { PluginDefinition } from "@logicsrc/plugin-core";
import { credentialSharingManifest } from "./manifest.js";
import { CredentialEngine, type CredentialEngineOptions } from "./engine.js";
import { listCredentialProviderManifests } from "./providers/index.js";

export const credentialSharingPlugin: PluginDefinition = {
  manifest: credentialSharingManifest,
  configDefaults: {
    enabled: true,
    default_policy: "approval_required_for_destructive",
    credential_home: "${LOGICSRC_CREDENTIAL_HOME}"
  },
  routes: [
    { method: "GET", path: "/api/credentials/providers", capability: "credentials.providers.list" },
    { method: "GET", path: "/api/credentials/inspect", capability: "credentials.inspect" },
    { method: "POST", path: "/api/credentials/diff", capability: "credentials.diff" },
    { method: "POST", path: "/api/credentials/plans", capability: "credentials.plan" },
    { method: "POST", path: "/api/credentials/plans/:id/approve", capability: "credentials.approve" },
    { method: "POST", path: "/api/credentials/plans/:id/sync", capability: "credentials.sync" },
    { method: "POST", path: "/api/credentials/runs/:id/rollback", capability: "credentials.rollback" },
    { method: "GET", path: "/api/credentials/runs/:id/audit", capability: "credentials.audit.read" }
  ],
  permissions: [
    "credentials:inspect",
    "credentials:diff",
    "credentials:plan",
    "credentials:approve",
    "credentials:sync",
    "credentials:rollback",
    "credentials:audit:read"
  ],
  tuiPanels: [{ id: "credential-sharing", title: "Credential Sharing" }]
};

/** Factory mirroring the LogicSRC Credential Sharing SDK spec. */
export function createCredentialEngine(options: CredentialEngineOptions = {}): CredentialEngine {
  return new CredentialEngine(options);
}

/** Provider listing without constructing an engine (used by the CLI `providers` command). */
export function listCredentialProviders() {
  return listCredentialProviderManifests();
}

export { credentialSharingManifest };
export { CredentialEngine, DEFAULT_CREDENTIAL_POLICY, endpointLabel } from "./engine.js";
export type { CredentialEngineOptions } from "./engine.js";
export {
  credentialProviders,
  credentialProviderRegistry,
  listCredentialProviderManifests,
  envProvider,
  dopplerProvider,
  railwayProvider,
  githubSecretsProvider,
  sshProvider,
  teamProvider,
  ROTATION_ENTRY_PREFIX,
  parseEnv,
  applyEnv,
  classifySshFile,
  decodeSshFile,
  defaultSshDirectory,
  encodeSshFile,
  isPassphraseless,
  readSshDirectory,
  secretNameForPath,
  sshDirectory,
  SSH_ENVELOPE_VERSION,
  type SshFile,
  type SshFileKind
} from "./providers/index.js";
export {
  TeamClient,
  TeamApiError,
  type TeamClientOptions,
  type RemoteUser,
  type RemoteTeam,
  type RemoteMember,
  type RemoteVault,
  type RemoteSecret,
  type RemoteGrantRow,
  type RemoteKeyInfo,
  type RemoteApiKey,
  type RemoteKeyGrant,
  type RemoteAuditRow,
  type CreateApiKeyInput,
  type RemoteRotationPlanItem,
  type RemoteRotationRun
} from "./client.js";
export {
  ensureApiKeyIdentity,
  ApiKeyAuthError,
  type EnsureApiKeyOptions,
  type EnsuredApiKey
} from "./machine-key.js";
export {
  generateIdentityKeyPair,
  generateVaultKey,
  wrapVaultKey,
  unwrapVaultKey,
  encryptValue,
  decryptValue,
  publicKeyForSecret,
  generatePqKeyPair,
  pqPublicKeyForSecret,
  isPqWrapped,
  isCurrentPqWrap,
  pqWrapVersion,
  pqPublicKeyKind,
  pqSecretKeyKind,
  needsPqUpgrade,
  upgradePqKeys,
  xwingPublicKeysOf,
  PqKeyMissingError,
  PQ_WRAP_PREFIX,
  PQ_WRAP_PREFIX_LEGACY,
  PQ_KEM,
  type PqKeyKind,
  type IdentityKeyPair,
  type WrapRecipient,
  type SealedValue
} from "./crypto.js";
export {
  PqDowngradeError,
  filePinStore,
  memoryPinStore,
  setPqPinStore,
  pqPinStore,
  pqFloorFromEnv,
  sealFloor,
  unwrapFloor,
  raiseSelfPin,
  type PqLevel,
  type PqPinStore
} from "./pq-policy.js";
export {
  loadOrCreateIdentity,
  readIdentity,
  saveIdentity,
  updateIdentity,
  requireAuth,
  verifyIdentityIntegrity,
  identityPath,
  logicsrcHome,
  defaultApiUrl,
  envApiUrl,
  resolveApiUrl,
  envApiKey,
  envIdentityKey,
  parseIdentitySecret,
  apiKeyPrefix,
  keyIdentityPath,
  activeKeyPath,
  readActiveKeyIdentity,
  setActiveKey,
  DEFAULT_API_URL,
  type LocalIdentity
} from "./identity.js";
export {
  createFileCredentialStore,
  createMemoryCredentialStore,
  defaultCredentialHome,
  type CredentialStore
} from "./store.js";
export { fingerprintValue, fingerprintsEqual } from "./fingerprint.js";
export {
  keyFingerprint,
  knownKeysPath,
  pinStatus,
  checkAndPinKey,
  repinKey,
  KeyChangedError,
  type KnownKey,
  type PinStatus
} from "./known-keys.js";
export {
  planVaultRekey,
  type RekeyPlan,
  type RekeyPlanInput,
  type RekeyMember,
  type SealedSecret
} from "./rekey.js";
export * from "./types.js";
