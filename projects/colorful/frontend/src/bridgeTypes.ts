import type { RecipeFingerprint, RecipeV1 } from '../../src/core/recipeV1.ts';

export type BridgeMode = 'hosted' | 'local';

export interface LocalCapabilities {
  readonly cull: boolean;
  readonly camera: boolean;
  readonly cullBaseUrl: string;
  readonly cameraBaseUrl: string;
}

export interface SessionInfo {
  readonly mode: BridgeMode;
  readonly signedIn: boolean;
  readonly userId: string | null;
  readonly role: 'owner' | 'contributor' | 'member' | 'public' | 'local';
}

export interface StoredRecipe {
  readonly id: string;
  readonly recipe: RecipeV1;
  readonly fingerprint: RecipeFingerprint;
  readonly source: 'starter' | 'user' | 'local';
  readonly revisionCount: number;
  readonly shareToken: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface RecipeRevision {
  readonly id: string;
  readonly recipeId: string;
  readonly revisionNumber: number;
  readonly fingerprint: RecipeFingerprint;
  readonly note: string;
  readonly recipe: RecipeV1;
  readonly createdAt: string;
}

export interface ShareLinkInfo {
  readonly token: string;
  readonly shareUrl: string;
  readonly createdAt: string;
}

export interface LocalCullSession {
  readonly id: string;
  readonly label: string;
  readonly photoCount: number;
  readonly picksCount: number;
  readonly updatedAt: string;
}

export interface LocalCullSummary {
  readonly connected: boolean;
  readonly endpoint: string;
  readonly sessions: readonly LocalCullSession[];
  readonly detail?: string;
}

export interface LocalCameraStatus {
  readonly connected: boolean;
  readonly endpoint: string;
  readonly targetLabel: string;
  readonly mountPath: string | null;
  readonly detail?: string;
}

export interface ColorfulBridge {
  readonly mode: BridgeMode;
  readonly localCapabilities: LocalCapabilities | null;
  getSession(): Promise<SessionInfo>;
  listRecipes(onWarning?: (message: string) => void): Promise<readonly StoredRecipe[]>;
  saveRecipe(recipe: RecipeV1, note?: string): Promise<StoredRecipe>;
  deleteRecipe(id: string): Promise<void>;
  shareRecipe(id: string): Promise<ShareLinkInfo>;
  revokeShare(id: string): Promise<void>;
  listRevisions(id: string): Promise<readonly RecipeRevision[]>;
  loadSharedRecipe(token: string): Promise<{ readonly recipe: RecipeV1; readonly fingerprint: RecipeFingerprint } | null>;
  listCullSessions?(): Promise<LocalCullSummary>;
  getCameraStatus?(): Promise<LocalCameraStatus>;
  pushRecipeToCamera?(recipe: RecipeV1, grkitText: string): Promise<{ readonly ok: boolean; readonly message: string }>;
}
