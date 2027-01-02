/** @jsxRuntime classic */
/** @jsx h */
/** @jsxFrag Fragment */
/**
 * A `view/2` renderer in Vue (ADR 0042 decision 8), the twin of `@zveltio/react`'s:
 * the same elements, classes and attributes, so one stylesheet fits both. What
 * is read, and what happens after a press or a save, is
 * `@zveltio/sdk/view/reader`; here it is only drawn.
 */
import {
  defineComponent,
  Fragment,
  h,
  inject,
  onBeforeUnmount,
  onMounted,
  type PropType,
  ref,
  shallowRef,
  watch,
  watchEffect,
} from 'vue';
import 'vue/jsx';
import type { ZveltioClient } from '@zveltio/sdk';
import {
  type Button,
  type ChartCategory,
  chartLayout,
  chartNumber,
  chartPeriod,
  matches,
  reportGroups,
  isBound,
  type View,
  type ViewScope,
} from '@zveltio/sdk/view';
import {
  cell,
  type Choice,
  type Column,
  type FileRequest,
  fileSize,
  formValues,
  type Loaded,
  NUMBERS,
  offered,
  reportCell,
  type Row,
  shown,
  type ViewHost,
  ViewPage,
} from '@zveltio/sdk/view/reader';
import { ZVELTIO_CLIENT_KEY } from './plugin.js';

export {
  actionInputs,
  type Column,
  DRAWN,
  type ExtensionPage,
  extensionPages,
  type FileRequest,
  formValues,
  holdPoller,
  type Loaded,
  loadView,
  type ViewHost,
} from '@zveltio/sdk/view/reader';

/** The box a chart is drawn in: it scales with its container, so a server draws it too. */
const CHART_WIDTH = 640;

/**
 * A chart as plain SVG and its table. `data-series` and `data-slot` (0 to 7, the
 * place in a palette) are for the front end's own colours; without any, the
 * marks take the text's colour at a strength of their own.
 */
function Chart({ node, t }: { node: Extract<Loaded, { kind: 'chart' }>; t: ViewHost['t'] }) {
  const { view: v, data, columns: cols, names, locale } = node;
  if (!data) return null;
  const [by, ...series] = cols as [Column, ...Column[]];
  const l = chartLayout(data, CHART_WIDTH);
  const pie = data.present === 'pie';
  const name = (c: ChartCategory) =>
    c.rest !== undefined
      ? `+${c.rest}`
      : c.key === null
        ? '—'
        : v.bucket
          ? chartPeriod(c.key, v.bucket, locale)
          : (names[String(c.key)] ?? cell(by, c.key));
  const text = (n: number | null | undefined, i: number, short = false) =>
    chartNumber(n ?? null, v.values[i]?.aggregate === 'count' ? 'number' : v.format, locale, short);
  const slot = (n: number | null) => ({
    'data-slot': n ?? 'rest',
    fill: `var(--zv-chart-${n === null ? 'rest' : n + 1}, currentColor)`,
    'fill-opacity': `var(--zv-chart-ink, ${n === null ? 0.25 : Math.max(0.3, 1 - n * 0.15)})`,
  });
  const says = (c: number, s = 0) => {
    const at = data.drawn[c] as ChartCategory;
    return <title>{`${name(at)}: ${text(at.values[s], s)}`}</title>;
  };
  return (
    <figure class="zv-chart" data-present={data.present}>
      {series.length > 1 && (
        <figcaption>
          {series.map((c, i) => (
            <span key={`${c.name}-${c.label}`} data-slot={i}>
              <svg width="10" height="10" aria-hidden="true">
                <rect width="10" height="10" {...slot(i)} />
              </svg>{' '}
              {t(c.label)}{' '}
            </span>
          ))}
        </figcaption>
      )}
      <svg
        viewBox={`0 0 ${l.width} ${l.height}`}
        style={{ width: '100%', maxWidth: `${l.width}px` }}
        role="img"
        aria-label={series.map((c) => t(c.label)).join(', ')}
        font-size="12"
      >
        {l.ticks.map(({ value, at }) => (
          <g key={value} fill="currentColor" stroke="none">
            <line
              x1={l.sideways ? at : l.plot.x0}
              x2={l.sideways ? at : l.plot.x1}
              y1={l.sideways ? l.plot.y0 : at}
              y2={l.sideways ? l.plot.y1 : at}
              stroke="currentColor"
              stroke-opacity="0.12"
            />
            <text
              x={l.sideways ? at : l.plot.x0 - 8}
              y={l.sideways ? l.plot.y1 + 16 : at + 4}
              text-anchor={l.sideways ? 'middle' : 'end'}
            >
              {text(value, 0, true)}
            </text>
          </g>
        ))}
        {l.bars.map((b) => (
          <path key={`${b.category}-${b.series}`} d={b.d} {...slot(b.series)}>
            {says(b.category, b.series)}
          </path>
        ))}
        {l.sideways &&
          series.length === 1 &&
          l.bars.map((b) => (
            <text key={b.category} x={b.end + 6} y={b.middle + 4} fill="currentColor">
              {text(data.drawn[b.category]?.values[0], 0, true)}
            </text>
          ))}
        {l.lines.map((line) => {
          const ink = slot(line.series);
          return (
            <g key={line.series}>
              {line.fill && <path d={line.fill} fill={ink.fill} fill-opacity="0.12" />}
              <path
                d={line.d}
                fill="none"
                stroke={ink.fill}
                stroke-opacity={ink['fill-opacity']}
                stroke-width="2"
              />
              {line.points.map((p) => (
                <circle key={p.category} cx={p.x} cy={p.y} r="3" {...ink}>
                  {says(p.category, line.series)}
                </circle>
              ))}
            </g>
          );
        })}
        {l.slices.map((x) => (
          <path key={x.category} d={x.d} {...slot(data.drawn[x.category]?.color ?? null)}>
            {says(x.category)}
          </path>
        ))}
        {l.names.map((n) => (
          <text
            key={n.category}
            x={n.x}
            y={n.y + (l.sideways ? 4 : 0)}
            text-anchor={l.sideways ? 'end' : 'middle'}
            fill="currentColor"
          >
            {name(data.drawn[n.category] as ChartCategory).slice(0, 26)}
          </text>
        ))}
      </svg>
      <details open={pie}>
        <summary>{t(by.label)}</summary>
        <table>
          <thead>
            <tr>
              <th>{t(by.label)}</th>
              {series.map((c) => (
                <th key={`${c.name}-${c.label}`}>{t(c.label)}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {(pie ? data.drawn : data.rows).map((c) => (
              <tr
                key={c.rest === undefined ? String(c.key) : 'rest'}
                data-slot={pie ? (c.color ?? 'rest') : undefined}
              >
                <td>
                  {pie && (
                    <svg width="10" height="10" aria-hidden="true">
                      <rect width="10" height="10" {...slot(c.color)} />
                    </svg>
                  )}{' '}
                  {name(c)}
                </td>
                {c.values.map((n, i) => (
                  <td key={series[i]?.label ?? i}>{text(n, i)}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </details>
      {data.truncated && <p role="note">…</p>}
    </figure>
  );
}

const Buttons = defineComponent({
  props: {
    buttons: { type: Array as PropType<Button[]> },
    host: { type: Object as PropType<ViewHost>, required: true },
    scope: { type: Object as PropType<ViewScope>, required: true },
  },
  setup(props) {
    // A `when` holds of a record: with none in scope (a toolbar) it cannot hold.
    const live = () =>
      (props.buttons ?? []).filter(
        (b) =>
          !('when' in b) ||
          !b.when ||
          (!!props.scope.record && matches(b.when, props.scope.record, props.scope)),
      );
    // The record meets the button's `busyWhen`: the work it started is under way.
    const working = (b: Button) =>
      'busyWhen' in b &&
      !!b.busyWhen &&
      !!props.scope.record &&
      matches(b.busyWhen, props.scope.record, props.scope);
    // In a browser only: on a server nothing is released.
    let release: (() => void) | undefined;
    const held = () => {
      const busy = live().some(working);
      if (busy && !release) release = props.host.hold?.();
      else if (!busy) {
        release?.();
        release = undefined;
      }
    };
    onMounted(() => watchEffect(held));
    onBeforeUnmount(() => release?.());
    return () =>
      live().length === 0 ? null : (
        <span class="zv-actions">
          {live().map((b, i) => (
            // A reference with no value yet (no row selected in the pane): disabled, never sent.
            <button
              key={i}
              type="button"
              disabled={working(b) || !isBound(b, props.scope)}
              aria-busy={working(b) || undefined}
              onClick={() => props.host.press(b, props.scope)}
            >
              {props.host.t(b.label) ||
                ('action' in b ? b.action : 'navigate' in b ? b.navigate : 'Save')}
            </button>
          ))}
        </span>
      );
  },
});

/** One labelled input of a form: a picker when it has `choices`. */
function Input({
  column: c,
  t,
  choices,
  value,
}: {
  column: Column;
  t: ViewHost['t'];
  choices?: Choice[];
  value?: unknown;
}) {
  const offers = choices ?? offered(c, value);
  return (
    // biome-ignore lint/a11y/noLabelWithoutControl: the input is inside the label in every branch
    <label>
      {t(c.label)}
      {offers ? (
        <select name={c.name}>
          <option value="" selected={shown(value) === ''} />
          {offers.map((o) => (
            <option key={o.id} value={o.id} selected={o.id === shown(value)}>
              {o.label}
            </option>
          ))}
        </select>
      ) : c.type === 'boolean' ? (
        <input type="checkbox" name={c.name} checked={value === true} />
      ) : (
        <input
          name={c.name}
          type={NUMBERS.has(c.type) ? 'number' : 'text'}
          step={NUMBERS.has(c.type) ? 'any' : undefined}
          {...{ '^value': shown(value) }}
        />
      )}
    </label>
  );
}

/** Draws what `loadView` read. Pure: everything it does goes through `host`. */
export function ViewRenderer({ node, host }: { node: Loaded; host: ViewHost }) {
  const { t } = host;
  const title = 'title' in node.view && node.view.title ? <h2>{t(node.view.title)}</h2> : null;
  const toolbar = 'actions' in node.view && node.view.actions && node.kind !== 'detail' && (
    <Buttons buttons={node.view.actions} host={host} scope={host.scope} />
  );
  const body = (() => {
    switch (node.kind) {
      case 'notice':
        return <p role="note">{node.text}</p>;
      case 'split':
        return (
          <div class="zv-split">
            {node.children.map((c, i) => (
              <ViewRenderer key={i} node={c} host={host} />
            ))}
          </div>
        );
      case 'tabs':
        return <Tabs node={node} host={host} />;
      case 'stat':
        return <output class="zv-stat">{shown(node.value)}</output>;
      case 'chart':
        return <Chart node={node} t={t} />;
      case 'report':
        return <Report node={node} host={host} />;
      case 'files':
        return <Files node={node} host={host} />;
      case 'chat':
        return <Chat node={node} host={host} />;
      case 'list': {
        const pane = node.view.id;
        const facets = node.facets.map((f) => (
          <span key={f.field} class="zv-facet" data-field={f.field}>
            {t(f.label)}
            {[{ value: undefined, label: 'all' }, ...f.options].map((o) => (
              <button
                key={String(o.value)}
                type="button"
                aria-pressed={f.picked === o.value}
                onClick={() => host.facet(node.view, f.field, o.value)}
              >
                {o.label}
              </button>
            ))}
          </span>
        ));
        return (
          <>
            {facets}
            <table class="zv-list">
              <thead>
                <tr>
                  {node.columns.map((c) => (
                    <th key={c.name}>{t(c.label)}</th>
                  ))}
                  {node.view.rowActions && <th />}
                </tr>
              </thead>
              <tbody>
                {node.rows.map((row, i) => (
                  <tr
                    key={String(row.id ?? i)}
                    onClick={pane ? () => host.select(pane, row) : undefined}
                    aria-selected={pane ? host.scope.selected?.[pane] === row.id : undefined}
                  >
                    {node.columns.map((c) => (
                      <td key={c.name}>{cell(c, row[c.name])}</td>
                    ))}
                    {node.view.rowActions && (
                      <td>
                        <Buttons
                          buttons={node.view.rowActions}
                          host={host}
                          scope={{ ...host.scope, record: row }}
                        />
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        );
      }
      case 'detail': {
        if (!node.record) return <p role="note">—</p>;
        const scope = { ...host.scope, record: node.record };
        return (
          <section class="zv-detail">
            {node.error && <p role="alert">{node.error}</p>}
            <Buttons buttons={node.view.actions} host={host} scope={scope} />
            <dl>
              {node.columns.map((c) => [
                <dt key={`t${c.name}`}>{t(c.label)}</dt>,
                <dd key={`d${c.name}`}>{cell(c, node.record?.[c.name])}</dd>,
              ])}
            </dl>
            {node.panels.map((p, i) => (
              <ViewRenderer key={i} node={p} host={{ ...host, scope }} />
            ))}
          </section>
        );
      }
      case 'form': {
        const scope = { ...host.scope, record: node.record ?? undefined };
        return (
          <form
            key={String(node.record?.id ?? 'new')}
            class="zv-form"
            onSubmit={(e: Event) => {
              e.preventDefault();
              const values = formValues(
                node.columns,
                new FormData(e.currentTarget as HTMLFormElement),
                node.record,
              );
              const at = (e as SubmitEvent).submitter?.getAttribute('data-at');
              host.save(node, values, at ? node.view.submit?.[Number(at)] : undefined);
            }}
          >
            {node.columns.map((c) => (
              <Input
                key={c.name}
                column={c}
                t={t}
                choices={node.picks[c.name]}
                value={node.record?.[c.name]}
              />
            ))}
            {node.view.lines && <p role="note">lines are not drawn here</p>}
            {node.view.submit?.length ? (
              node.view.submit.map(
                (b, i) =>
                  (!('when' in b) || matches(b.when, scope.record ?? {}, scope)) && (
                    <button key={i} type="submit" data-at={i}>
                      {t(b.label) || ('action' in b ? b.action : 'Save')}
                    </button>
                  ),
              )
            ) : (
              <button type="submit">Save</button>
            )}
          </form>
        );
      }
    }
  })();
  return (
    <div class={`zv-view zv-${node.kind}`} data-kind={node.from ?? node.kind}>
      {title}
      {toolbar}
      {body}
    </div>
  );
}

/** A report: its inputs, the totals of the answer, and its rows under their headings. */
function Report({ node, host }: { node: Extract<Loaded, { kind: 'report' }>; host: ViewHost }) {
  const { view: v, answer, locale } = node;
  const { t } = host;
  const of = (name: string) => v.columns.find((c) => c.field === name);
  const head = node.columns.find((c) => c.name === v.groupBy);
  const cols = node.columns.filter((c) => c.name !== v.groupBy);
  return (
    <>
      {node.inputs.length > 0 && (
        <form
          class="zv-prompt"
          onSubmit={(e: Event) => {
            e.preventDefault();
            host.report(
              v,
              formValues(node.inputs, new FormData(e.currentTarget as HTMLFormElement)),
            );
          }}
        >
          {node.inputs.map((c) => (
            <Input
              key={c.name}
              column={c}
              t={t}
              choices={node.picks[c.name]}
              value={node.asked[c.name]}
            />
          ))}
          <button type="submit">Show</button>
        </form>
      )}
      {node.error && <p role="alert">{node.error}</p>}
      {answer && node.summary.length > 0 && (
        <dl class="zv-summary">
          {node.summary.map((c, i) => [
            <dt key={`t${c.name}`}>{t(c.label)}</dt>,
            <dd key={`d${c.name}`}>
              {reportCell(c, v.summary?.[i], answer.totals[c.name], locale)}
            </dd>,
          ])}
        </dl>
      )}
      {answer && (
        <table class="zv-report">
          <thead>
            <tr>
              {cols.map((c) => (
                <th key={c.name}>{t(c.label)}</th>
              ))}
            </tr>
          </thead>
          {reportGroups(answer.rows, v.groupBy).map((g, i) => (
            <tbody key={i}>
              {head && (
                <tr>
                  <th colspan={cols.length}>{reportCell(head, of(head.name), g.value, locale)}</th>
                </tr>
              )}
              {g.rows.map((row, r) => (
                <tr key={r}>
                  {cols.map((c) => (
                    <td key={c.name}>{reportCell(c, of(c.name), row[c.name], locale)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          ))}
        </table>
      )}
    </>
  );
}

/** The stored files of a folder, and what the page can do with them. */
function Files({ node, host }: { node: Extract<Loaded, { kind: 'files' }>; host: ViewHost }) {
  const { view: v, locale } = node;
  const { t } = host;
  const pane = v.id;
  const ask = host.file && ((x: FileRequest) => host.file?.(node, x));
  const named = (was = '') => window.prompt('Folder name', was)?.trim();
  return (
    <>
      <nav class="zv-trail">
        <button type="button" onClick={() => ask?.({ do: 'folder', id: null })}>
          Files
        </button>
        {node.trail.map((f) => (
          <button key={f.id} type="button" onClick={() => ask?.({ do: 'folder', id: f.id })}>
            {f.name}
          </button>
        ))}
      </nav>
      {node.quota && (
        <small>{`${fileSize(node.quota.used, locale)} / ${fileSize(node.quota.allowed, locale)}`}</small>
      )}
      {ask && (
        <span class="zv-actions">
          <button
            type="button"
            onClick={() => {
              const name = named();
              if (name) ask({ do: 'newFolder', name });
            }}
          >
            New folder
          </button>
          <label>
            Upload
            <input
              type="file"
              multiple
              onChange={(e: Event) => {
                const from = e.currentTarget as HTMLInputElement;
                const files = [...(from.files ?? [])];
                from.value = '';
                if (files.length) ask({ do: 'upload', files });
              }}
            />
          </label>
        </span>
      )}
      <table class="zv-files">
        <tbody>
          {node.folders.map((f) => (
            <tr key={f.id} data-folder={f.id}>
              <td colspan={2}>
                <button type="button" onClick={() => ask?.({ do: 'folder', id: f.id })}>
                  {f.name}
                </button>
              </td>
              <td>
                {ask && (
                  <span class="zv-actions">
                    <button
                      type="button"
                      onClick={() => {
                        const name = named(f.name);
                        if (name && name !== f.name) ask({ do: 'renameFolder', id: f.id, name });
                      }}
                    >
                      Rename
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        if (window.confirm('Delete this folder? What is in it moves to the top.'))
                          ask({ do: 'deleteFolder', id: f.id });
                      }}
                    >
                      Delete
                    </button>
                  </span>
                )}
              </td>
            </tr>
          ))}
          {node.files.map((f) => {
            const id = String(f.id);
            const shared = f.visibility === 'tenant';
            const marked = node.marks[id];
            return (
              <tr
                key={id}
                data-file={id}
                onClick={pane ? () => host.select(pane, f) : undefined}
                aria-selected={pane ? host.scope.selected?.[pane] === f.id : undefined}
              >
                <td>
                  <button type="button" onClick={() => ask?.({ do: 'open', id })}>
                    {shown(f.original_name)}
                  </button>
                </td>
                <td>{fileSize(f.size, locale)}</td>
                <td>
                  {ask && (
                    <span class="zv-actions">
                      {v.mark && (
                        <button
                          type="button"
                          aria-pressed={marked !== undefined}
                          onClick={() => ask({ do: 'mark', id, record: marked })}
                        >
                          {t(v.mark.label)}
                        </button>
                      )}
                      <button
                        type="button"
                        aria-pressed={shared}
                        onClick={() => ask({ do: 'share', id, shared: !shared })}
                      >
                        Shared
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          if (window.confirm('Delete this file?')) ask({ do: 'delete', id });
                        }}
                      >
                        Delete
                      </button>
                    </span>
                  )}
                  <Buttons
                    buttons={v.rowActions}
                    host={host}
                    scope={{ ...host.scope, record: f }}
                  />
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {node.more && <p role="note">…</p>}
    </>
  );
}

/** A conversation and the box that continues it, or begins one. */
const Chat = defineComponent({
  props: {
    node: { type: Object as PropType<Extract<Loaded, { kind: 'chat' }>>, required: true },
    host: { type: Object as PropType<ViewHost>, required: true },
  },
  setup(props) {
    const text = ref(props.node.draft);
    const sending = ref(false);
    return () => {
      const { node, host } = props;
      const pane = node.view.send.starts?.pane;
      if (node.waiting) return <p role="note">—</p>;
      const still = sending.value || node.busy;
      return (
        <>
          {pane && host.scope.selected?.[pane] != null && (
            <button type="button" onClick={() => host.select(pane, {})}>
              New
            </button>
          )}
          <ol class="zv-messages" aria-live="polite">
            {node.messages.map((x) => (
              <li key={x.id} data-mine={String(x.mine)} aria-busy={x.busy || undefined}>
                {x.error ? <span role="alert">{x.error}</span> : x.busy && !x.text ? '…' : x.text}
              </li>
            ))}
          </ol>
          {host.say && (
            <form
              class="zv-say"
              onSubmit={(e: Event) => {
                e.preventDefault();
                if (still || !text.value.trim()) return;
                sending.value = true;
                host.say?.(node.view, text.value.trim()).then((sent) => {
                  if (sent) text.value = '';
                  sending.value = false;
                });
              }}
            >
              <textarea
                aria-label="Message"
                rows={2}
                value={text.value}
                onInput={(e: Event) => {
                  text.value = (e.currentTarget as HTMLTextAreaElement).value;
                }}
              />
              <button type="submit" disabled={still || !text.value.trim()}>
                Send
              </button>
            </form>
          )}
        </>
      );
    };
  },
});

const Tabs = defineComponent({
  props: {
    node: { type: Object as PropType<Extract<Loaded, { children: Loaded[] }>>, required: true },
    host: { type: Object as PropType<ViewHost>, required: true },
  },
  setup(props) {
    const at = ref(0);
    return () => {
      const { node, host } = props;
      const tabs = node.view.type === 'tabs' ? node.view.items : [];
      const open = node.children[at.value];
      return (
        <div class="zv-tabs">
          <div role="tablist">
            {tabs.map((v, i) => (
              <button
                key={i}
                type="button"
                role="tab"
                aria-selected={i === at.value}
                onClick={() => {
                  at.value = i;
                }}
              >
                {host.t(v.title) || v.type}
              </button>
            ))}
          </div>
          {open ? <ViewRenderer key={at.value} node={open} host={host} /> : null}
        </div>
      );
    };
  },
});

/** A view in a browser: read, drawn, and read again after a selection or an action. */
export const ExtensionView = defineComponent({
  name: 'ExtensionView',
  props: {
    extension: { type: String, required: true },
    view: { type: Object as PropType<View>, required: true },
    /** `$param`. Read once: give the component a new `key` to open it with others. */
    params: { type: Object as PropType<Row> },
    /** `$user`. */
    user: { type: String },
    t: { type: Function as PropType<(s?: string) => string> },
    /** The reader's language, for the names of fields and choices (`ro`, `de-AT`). */
    locale: { type: String },
  },
  emits: {
    /** A `navigate` button or a `{ view: "<id>" }` result: the page that owns `id` opens it. */
    navigate: (_view: string, _params: Row) => true,
  },
  setup(props, { emit }) {
    const client = inject<ZveltioClient>(ZVELTIO_CLIENT_KEY);
    if (!client) throw new Error('ExtensionView must be used within ZveltioPlugin');
    const page = new ViewPage({
      client,
      extension: props.extension,
      view: props.view,
      params: props.params,
      user: props.user,
      t: (s) => (props.t ? props.t(s) : (s ?? '')),
      locale: props.locale,
      onNavigate: (view, params) => emit('navigate', view, params),
    });
    const state = shallowRef(page.state);
    page.subscribe(() => {
      state.value = page.state;
    });
    watch(
      () => [props.extension, props.locale] as const,
      ([extension, locale]) => page.update({ extension, locale }),
    );
    onMounted(() => page.read());
    onBeforeUnmount(() => page.stop());
    return () => {
      const { node, note, asking } = state.value;
      const { host } = page;
      return (
        <>
          {note ? <p role="status">{note}</p> : null}
          {asking ? (
            <form
              class="zv-prompt"
              onSubmit={(e: Event) => {
                e.preventDefault();
                page.answer(
                  formValues(asking.columns, new FormData(e.currentTarget as HTMLFormElement)),
                );
              }}
            >
              {asking.columns.map((c) => (
                <Input
                  key={c.name}
                  column={c}
                  t={host.t}
                  choices={asking.choices[c.name]}
                  value={asking.start[c.name]}
                />
              ))}
              <button type="submit">OK</button>
              <button type="button" onClick={() => page.cancel()}>
                Cancel
              </button>
            </form>
          ) : null}
          {node ? <ViewRenderer node={node} host={host} /> : <p aria-busy="true" />}
        </>
      );
    };
  },
});
