<script lang="ts" module>
/** A comment as `GET /api/revisions/record/:collection/:id/comments` answers it. */
export interface RecordComment {
  id: string;
  comment: string;
  user_id: string | null;
  user_name: string | null;
  user_email: string | null;
  created_at: string;
}

/** What the host does, as the signed-in user. */
export interface CommentHost {
  /** `null` for a record that takes none (a virtual collection's). */
  list: () => Promise<RecordComment[] | null>;
  add: (comment: string) => Promise<unknown>;
  remove: (id: string) => Promise<unknown>;
  /** Whether to offer the person its deletion; the engine decides. */
  mayRemove: (comment: RecordComment) => boolean;
  /** An instant as the reader reads it. */
  date: (instant: string) => string;
}

/** `GET`, `POST` and `DELETE` of one record's comments, through the host's client. */
export function recordComments(
  client: {
    get: (path: string) => Promise<unknown>;
    post: (path: string, body: unknown) => Promise<unknown>;
    delete: (path: string) => Promise<unknown>;
  },
  collection: string,
  id: string,
): Pick<CommentHost, 'list' | 'add' | 'remove'> {
  const path = `/api/revisions/record/${encodeURIComponent(collection)}/${encodeURIComponent(id)}/comments`;
  return {
    list: async () => {
      try {
        return ((await client.get(path)) as { comments: RecordComment[] }).comments;
      } catch (err) {
        if ((err as { status?: number }).status === 400) return null;
        throw err;
      }
    },
    add: (comment) => client.post(path, { comment }),
    remove: (comment) =>
      client.delete(`/api/revisions/record/comments/${encodeURIComponent(comment)}`),
  };
}
</script>

<script lang="ts">
/**
 * What people said about one record (`@zveltio/ui`): the comments, oldest first,
 * and a box that adds one. Mount it anew (`{#key}`) for another record.
 */
let {
  host,
  labels,
}: {
  host: CommentHost;
  labels: {
    title: string;
    none: string;
    add: string;
    placeholder: string;
    remove: string;
    /** Whose account is gone. */
    unknown: string;
  };
} = $props();

/** As the engine takes it. */
const LONGEST = 2000;

let comments = $state<RecordComment[] | null>();
let text = $state('');
let busy = $state(false);
let problem = $state('');

async function run(work: () => Promise<unknown>): Promise<boolean> {
  busy = true;
  problem = '';
  try {
    await work();
    comments = await host.list();
    return true;
  } catch (err) {
    problem = err instanceof Error ? err.message : String(err);
    return false;
  } finally {
    busy = false;
  }
}
run(async () => {});

async function add(e: SubmitEvent) {
  e.preventDefault();
  const comment = text.trim();
  if (comment && (await run(() => host.add(comment)))) text = '';
}
</script>

{#if comments !== null}
<section class="space-y-3" aria-label={labels.title}>
  <h2 class="text-sm font-semibold">{labels.title}</h2>
  {#if comments?.length}
    <ol class="space-y-3">
      {#each comments as c (c.id)}
        <li class="text-sm">
          <p class="flex items-center gap-2 text-xs text-base-content/65">
            <span class="font-medium">{c.user_name || c.user_email || labels.unknown}</span>
            <time datetime={c.created_at}>{host.date(c.created_at)}</time>
            {#if host.mayRemove(c)}
              <button type="button" class="btn btn-ghost btn-xs ml-auto" disabled={busy}
                onclick={() => run(() => host.remove(c.id))}>{labels.remove}</button>
            {/if}
          </p>
          <p class="whitespace-pre-wrap break-words">{c.comment}</p>
        </li>
      {/each}
    </ol>
  {:else if comments}
    <p class="text-xs text-base-content/65">{labels.none}</p>
  {/if}
  {#if problem}<p role="alert" class="text-sm text-error">{problem}</p>{/if}
  {#if comments}
    <form class="space-y-2" onsubmit={add}>
      <textarea class="textarea w-full" rows="2" maxlength={LONGEST} aria-label={labels.placeholder}
        placeholder={labels.placeholder} bind:value={text}></textarea>
      <button class="btn btn-sm" disabled={busy || !text.trim()}>{labels.add}</button>
    </form>
  {/if}
</section>
{/if}
