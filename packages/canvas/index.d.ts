export interface HttpContext {
  request: Request;
  params: Record<string, string>;
  url: URL;
}

export type HttpResolver = (ctx: HttpContext) => Response | unknown | Promise<Response | unknown>;

export interface HttpHandler {
  method: string;
  pattern: string;
  match(method: string, url: URL): Record<string, string> | null;
  resolver: HttpResolver;
}

export const http: {
  get(pattern: string, resolver: HttpResolver): HttpHandler;
  post(pattern: string, resolver: HttpResolver): HttpHandler;
  put(pattern: string, resolver: HttpResolver): HttpHandler;
  patch(pattern: string, resolver: HttpResolver): HttpHandler;
  delete(pattern: string, resolver: HttpResolver): HttpHandler;
};

export function json(body: unknown, init?: ResponseInit): Response;

export interface FixtureConfig {
  label?: string;
  auth?: Record<string, unknown> | null;
  handlers?: HttpHandler[];
  storage?: Record<string, unknown> | null;
  now?: string | number | Date | null;
}

export interface Fixture extends FixtureConfig {
  id: string;
}

export interface ScreenState {
  fixture?: Fixture | string;
  query?: Record<string, string | number | boolean>;
  play?: (doc: Document, win: Window) => boolean | void | Promise<boolean | void>;
}

export interface ScreenConfig {
  title?: string;
  route?: string;
  status?: 'live' | 'planned';
  spec?: string;
  defaultViewport?: string | null;
  heightMode?: 'viewport' | 'full' | null;
  states?: Record<string, ScreenState>;
}

export interface Screen extends ScreenConfig {
  id: string;
}

export interface FlowTransition {
  label?: string;
  to: string;
  kind?: 'primary' | 'branch';
}

export interface FlowStep {
  id?: string;
  screen: Screen;
  state?: string;
  next?: string;
  nextLabel?: string;
  transitions?: FlowTransition[];
}

export interface FlowConfig {
  title?: string;
  description?: string;
  steps: FlowStep[];
}

export interface Flow extends FlowConfig {
  id: string;
}

export interface ProjectConfig {
  title?: string;
  description?: string;
  baseUrl?: string;
  flows: Flow[];
  screens?: Screen[];
}

export interface Project extends ProjectConfig {
  id: string;
}

export function defineFixture(id: string, config?: FixtureConfig): Fixture;
export function extendFixture(base: Fixture, id: string, overrides?: FixtureConfig): Fixture;
export function defineScreen(id: string, config: ScreenConfig): Screen;
export function defineFlow(id: string, config: FlowConfig): Flow;
export function defineProject(id: string, config: ProjectConfig): Project;
export function getFixture(id: string): Fixture | null;
export function getScreen(id: string): Screen | null;
export function listProjects(): Project[];
export function clearCanvasRegistry(): void;
export function computeFlowLayout(
  flow: Flow,
  options?: { frameWidth?: number; colGap?: number; rowGap?: number },
): { nodes: Array<FlowStep & { id: string; state: string; col: number; row: number; x: number; y: number }>; edges: Array<{ from: string; to: string; label: string; kind: string }>; cols: number; rows: number };
