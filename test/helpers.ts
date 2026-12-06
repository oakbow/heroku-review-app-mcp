import { HerokuClient } from "../src/heroku.js";

export interface Call {
  method: string;
  url: string;
  body?: unknown;
  headers: Record<string, string>;
}

type Route = { status?: number; json?: unknown; text?: string } | ((call: Call) => { status?: number; json?: unknown; text?: string });

/** A HerokuClient whose fetch answers from a table of "METHOD url" routes and records every call. */
export function fakeClient(routes: Record<string, Route>, token = "test-token") {
  const calls: Call[] = [];
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const call: Call = {
      method,
      url,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
      headers: (init?.headers ?? {}) as Record<string, string>,
    };
    calls.push(call);
    const route = routes[`${method} ${url}`];
    if (!route) return new Response(JSON.stringify({ id: "not_found", message: "Couldn't find that resource." }), { status: 404 });
    const r = typeof route === "function" ? route(call) : route;
    return new Response(r.text ?? JSON.stringify(r.json ?? {}), { status: r.status ?? 200 });
  }) as typeof fetch;
  return { client: new HerokuClient(token, fetchFn), calls, fetchFn };
}

export const PIPELINE_ID = "11111111-1111-4111-8111-111111111111";
export const REVIEW_APP_ID = "22222222-2222-4222-8222-222222222222";
export const PROD_APP_ID = "33333333-3333-4333-8333-333333333333";
export const RA_ID = "44444444-4444-4444-8444-444444444444";
export const API = "https://api.heroku.com";

export function baseRoutes(reviewApps: unknown): Record<string, Route> {
  return {
    [`GET ${API}/pipelines/acme`]: { json: { id: PIPELINE_ID, name: "acme" } },
    [`GET ${API}/pipelines/${PIPELINE_ID}/review-apps`]: { json: reviewApps },
    [`GET ${API}/apps/acme-pr-12`]: { json: { id: REVIEW_APP_ID, name: "acme-pr-12" } },
    [`GET ${API}/apps/${REVIEW_APP_ID}`]: { json: { id: REVIEW_APP_ID, name: "acme-pr-12" } },
    [`GET ${API}/apps/acme-production`]: { json: { id: PROD_APP_ID, name: "acme-production" } },
    [`GET ${API}/apps/${PROD_APP_ID}`]: { json: { id: PROD_APP_ID, name: "acme-production" } },
  };
}

export const created = { id: RA_ID, app: { id: REVIEW_APP_ID }, branch: "feature/x", pr_number: 12, status: "created" };
