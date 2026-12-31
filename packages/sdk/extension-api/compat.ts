// Type-level proof that the live `src/extension` types still accept what an
// extension written against `v2.d.ts` does. Checked by `bun run
// check:extension-api`; nothing here runs. The manifests, collection files and
// views are held by `samples/` and the engine's `extension-api-v2.test.ts`.
//
// Direction matters. What the engine hands an extension (a host, a record) may
// grow: live assignable to v2. What an extension hands the engine (an action,
// a query, an option) must still be accepted: v2 assignable to live.

import type * as Live from '../src/extension/index.js';
import { ActionRefusal as LiveRefusal, todayIn as liveTodayIn } from '../src/extension/index.js';
import type * as V2 from './v2.js';

type Assignable<From, To> = [From] extends [To] ? true : false;
const ok = <T extends true>(): T => true as T;

// TypeScript compares method parameters bivariantly, so a host method that
// grew a required argument still "assigns". Check each method both ways by hand:
// v2 arguments must still be accepted, live results must still satisfy v2.
// `-?` and `NonNullable` look inside optional members, `host.files` for one.
type MethodsCompat<L, F> = {
  [K in keyof F]-?: K extends keyof L
    ? NonNullable<F[K]> extends (...args: infer FP) => infer FR
      ? NonNullable<L[K]> extends (...args: infer LP) => infer LR
        ? Assignable<FP, LP> extends true
          ? Assignable<LR, FR>
          : false
        : false
      : true
    : false;
}[keyof F];

/** A host object: it still has every member, and each call still means the same. */
type Hosts<L, F> =
  Assignable<L, F> extends true ? ([MethodsCompat<L, F>] extends [true] ? true : false) : false;

// An object type with a key removed still "assigns" (extra properties pass), but
// the engine would then ignore what an extension sends in it.
type NoKeysRemoved<F, L> = [Exclude<keyof F, keyof L>] extends [never] ? true : false;

/** An object an extension sends: accepted, and no key of it ignored. */
type Accepts<F, L> = Assignable<F, L> extends true ? NoKeysRemoved<F, L> : false;

/** The argument `N` of a method that may be optional, without its `undefined`. */
type Arg<M, N extends number> =
  NonNullable<M> extends (...args: infer P) => unknown ? NonNullable<P[N]> : never;

// ── What the engine hands an extension ──────────────────────────────────────
ok<Hosts<Live.ActionHost, V2.ActionHost>>();
ok<Hosts<NonNullable<Live.ActionHost['actions']>, NonNullable<V2.ActionHost['actions']>>>();
ok<Hosts<Live.JobHost, V2.JobHost>>();
ok<Hosts<NonNullable<Live.JobHost['egress']>, NonNullable<V2.JobHost['egress']>>>();
ok<Hosts<Live.RouteHost, V2.RouteHost>>();
ok<Hosts<Live.DeclaredRouteHost, V2.DeclaredRouteHost>>();
ok<Hosts<Live.HostCollections, V2.HostCollections>>();
ok<Hosts<Live.OwnCollections, V2.OwnCollections>>();
ok<Hosts<Live.ActionHostFiles, V2.ActionHostFiles>>();
ok<Hosts<Live.ActionHostPdf, V2.ActionHostPdf>>();
ok<Hosts<Live.HostFiles, V2.HostFiles>>();
ok<Hosts<Live.CallerFiles, V2.CallerFiles>>();
ok<Hosts<Live.JobMail, V2.JobMail>>();
ok<Hosts<Live.JobTcpStream, V2.JobTcpStream>>();
ok<Hosts<Live.RouteIdentity, V2.RouteIdentity>>();
ok<Assignable<Live.RouteHandlerContext, V2.RouteHandlerContext>>();
ok<Assignable<Live.HostFile, V2.HostFile>>();
ok<Assignable<Live.DirectoryAccount, V2.DirectoryAccount>>();
ok<Assignable<Live.RecordList, V2.RecordList>>();
ok<Assignable<Live.CatalogCollection, V2.CatalogCollection>>();
ok<Assignable<Live.CatalogField, V2.CatalogField>>();

// ── What an extension hands the engine ──────────────────────────────────────
ok<Accepts<V2.ZveltioExtension, Live.ZveltioExtension>>();
ok<Assignable<V2.ExtensionAction, Live.ExtensionAction>>();
ok<Assignable<V2.ExtensionJob, Live.ExtensionJob>>();
ok<Assignable<V2.RouteHandler, Live.RouteHandler>>();
ok<Accepts<V2.DataApiReadQuery, Live.DataApiReadQuery>>();
ok<Assignable<V2.FilterOp, Live.FilterOp>>();
ok<Assignable<V2.UpdateExpect, Live.UpdateExpect>>();
ok<Assignable<V2.RefusalStatus, Live.RefusalStatus>>();
ok<Accepts<V2.PdfRenderOptions, Live.PdfRenderOptions>>();
ok<Accepts<V2.ActionFiles, Live.ActionFiles>>();
ok<Accepts<V2.ExpireRule, Live.ExpireRule>>();
ok<Accepts<V2.JobMailMessage, Live.JobMailMessage>>();
ok<Accepts<V2.JobTcpOptions, Live.JobTcpOptions>>();
ok<Accepts<V2.DirectoryProvisionInput, Live.DirectoryProvisionInput>>();
ok<Accepts<Arg<V2.ActionHost['enqueue'], 2>, Arg<Live.ActionHost['enqueue'], 2>>>();
ok<Accepts<Arg<V2.HostCollections['update'], 3>, Arg<Live.HostCollections['update'], 3>>>();
ok<Accepts<Arg<V2.ActionHostFiles['put'], 1>, Arg<Live.ActionHostFiles['put'], 1>>>();
ok<Accepts<Arg<V2.CallerFiles['put'], 2>, Arg<Live.CallerFiles['put'], 2>>>();
ok<Accepts<Arg<V2.RouteIdentity['update'], 1>, Arg<Live.RouteIdentity['update'], 1>>>();
ok<Accepts<Arg<V2.RouteIdentity['list'], 0>, Arg<Live.RouteIdentity['list'], 0>>>();

// ── Runtime exports ─────────────────────────────────────────────────────────
// Not the classes whole: each `unique symbol` is its own type. The engine
// matches the refusal by `Symbol.for` key, which `action-refusal.test.ts` pins.
ok<
  Assignable<
    ConstructorParameters<typeof V2.ActionRefusal>,
    ConstructorParameters<typeof LiveRefusal>
  >
>();
ok<
  Assignable<
    Pick<LiveRefusal, 'status' | 'code' | 'message'>,
    Pick<V2.ActionRefusal, 'status' | 'code' | 'message'>
  >
>();
ok<Assignable<typeof liveTodayIn, typeof V2.todayIn>>();

// No member of `ZveltioExtension` became required.
export const bare: Live.ZveltioExtension = {};
