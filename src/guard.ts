import { HerokuClient, HerokuError } from "./heroku.js";

export interface ReviewAppRecord {
  id: string;
  app: { id: string } | null;
  branch: string;
  pr_number: number | null;
  status: string;
  error_status?: string | null;
  message?: string | null;
}

export interface ResolvedReviewApp {
  reviewAppId: string;
  appId: string | null;
  appName: string | null;
  branch: string;
  prNumber: number | null;
  status: string;
  message: string | null;
}

export class GuardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GuardError";
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const APP_NAME = /^[a-z][a-z0-9-]{1,29}$/;

/**
 * The only way a tool obtains an app to act on. An app is accepted when, and
 * only when, its id appears in the pinned pipeline's review-app list at the
 * moment of the call. Pipeline couplings and name patterns are deliberately not
 * consulted: couplings include staging/production, and names prove nothing.
 * Every failure to establish membership — lookup error, truncated list, a
 * record without an app — rejects.
 */
export class ReviewAppGuard {
  private pipelineId: string | undefined;

  constructor(
    private readonly client: HerokuClient,
    private readonly pipeline: string,
  ) {
    if (!pipeline) throw new GuardError("no pipeline configured");
  }

  async resolvePipelineId(): Promise<string> {
    if (this.pipelineId) return this.pipelineId;
    const p = await this.client.get<{ id?: string }>(`/pipelines/${encodeURIComponent(this.pipeline)}`);
    if (!p?.id || !UUID.test(p.id)) throw new GuardError(`pipeline '${this.pipeline}' did not resolve to an id`);
    this.pipelineId = p.id;
    return p.id;
  }

  async list(): Promise<ReviewAppRecord[]> {
    const id = await this.resolvePipelineId();
    const apps = await this.client.get<unknown>(`/pipelines/${id}/review-apps`);
    if (!Array.isArray(apps)) throw new GuardError("unexpected review-apps response (not a list)");
    for (const ra of apps) {
      if (!ra || typeof ra.id !== "string" || typeof ra.status !== "string") {
        throw new GuardError("unexpected review-apps response (malformed record)");
      }
    }
    return apps as ReviewAppRecord[];
  }

  /**
   * Resolves a PR number or app name to a review app of the pinned pipeline.
   * The returned appId/appName come from the API, never from the caller's text.
   */
  async resolve(target: { pr?: number; app?: string }): Promise<ResolvedReviewApp> {
    const hasPr = target.pr !== undefined;
    const hasApp = target.app !== undefined && target.app !== "";
    if (hasPr === hasApp) throw new GuardError("pass exactly one of 'pr' or 'app'");

    const apps = await this.list();
    let record: ReviewAppRecord;
    let appName: string | null = null;

    if (hasPr) {
      const pr = target.pr as number;
      if (!Number.isInteger(pr) || pr <= 0) throw new GuardError(`invalid PR number: ${pr}`);
      const matches = apps.filter((ra) => ra.pr_number === pr);
      if (matches.length === 0) throw new GuardError(`PR #${pr} has no review app in pipeline '${this.pipeline}'`);
      if (matches.length > 1) throw new GuardError(`PR #${pr} has several review apps; pass the app name instead`);
      record = matches[0]!;
    } else {
      const name = target.app as string;
      if (!APP_NAME.test(name)) throw new GuardError(`invalid app name: '${name}'`);
      let app: { id?: string; name?: string };
      try {
        app = await this.client.get(`/apps/${name}`);
      } catch (e) {
        if (e instanceof HerokuError && e.status === 404) {
          throw new GuardError(`'${name}' is not a review app of pipeline '${this.pipeline}'`);
        }
        throw e;
      }
      if (!app?.id || !UUID.test(app.id)) throw new GuardError(`app lookup for '${name}' returned no id`);
      const match = apps.find((ra) => ra.app?.id === app.id);
      if (!match) throw new GuardError(`'${name}' is not a review app of pipeline '${this.pipeline}'`);
      record = match;
      appName = app.name ?? null;
    }

    return this.describe(record, appName);
  }

  /** Every review app of the pipeline, with app names looked up by id. */
  async listResolved(): Promise<ResolvedReviewApp[]> {
    const out: ResolvedReviewApp[] = [];
    for (const record of await this.list()) out.push(await this.describe(record, null));
    return out;
  }

  private async describe(record: ReviewAppRecord, knownName: string | null): Promise<ResolvedReviewApp> {
    let appName = knownName;
    const appId = record.app?.id ?? null;
    if (appId !== null && !UUID.test(appId)) throw new GuardError("review app record carries a malformed app id");
    if (appId && !appName) {
      const app = await this.client.get<{ id?: string; name?: string }>(`/apps/${appId}`);
      if (app?.id !== appId || !app.name) throw new GuardError("app lookup by id returned a different app");
      appName = app.name;
    }
    return {
      reviewAppId: record.id,
      appId,
      appName,
      branch: record.branch,
      prNumber: record.pr_number ?? null,
      status: record.status,
      message: [record.error_status, record.message].filter(Boolean).join(": ") || null,
    };
  }

  /** Like resolve(), but only for an app that is fully created and can run things. */
  async resolveRunnable(target: { pr?: number; app?: string }): Promise<ResolvedReviewApp & { appId: string; appName: string }> {
    const ra = await this.resolve(target);
    if (ra.status !== "created" || !ra.appId || !ra.appName) {
      throw new GuardError(`review app is not ready (status '${ra.status}')`);
    }
    return ra as ResolvedReviewApp & { appId: string; appName: string };
  }
}
