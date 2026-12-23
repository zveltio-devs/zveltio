/**
 * The floor scanner against a mocked engine and a mocked camera: a label's code
 * looks the lot up once, the lot's actions carry its id, and a device without a
 * camera still reaches a lot by hand. The camera and the decoder themselves are
 * the `qr` package; what is held here is when Studio opens and closes it.
 */
import { validateView } from '@zveltio/sdk/view';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { LOT_VIEW } from './traceability-scanner-view.js';

const LOT = '11111111-2222-4333-8444-555555555555';
const { post, list, stop, frame, open } = vi.hoisted(() => ({
  post: vi.fn(),
  list: vi.fn(),
  stop: vi.fn(),
  /** What the camera sees, and the loop that reads it. */
  frame: { text: undefined as string | undefined, run: async () => {} },
  open: vi.fn(),
}));

vi.mock('qr/dom.js', () => ({
  QRCanvas: class {},
  rearCamera: open,
  frameLoop: (cb: () => Promise<void>) => {
    frame.run = cb;
    return () => {
      frame.run = async () => {};
    };
  },
}));
const input = (properties: object, required: string[]) => ({
  type: 'object',
  properties,
  required,
});
vi.mock('#lib/api.js', () => ({
  api: {
    get: async (url: string) =>
      url === '/api/actions'
        ? {
            actions: [
              {
                name: 'consumeLot',
                input: input({ quantity_used: { type: 'number' } }, ['quantity_used']),
              },
              {
                name: 'directDispatch',
                input: input({ customer_name: { type: 'string' } }, ['customer_name']),
              },
              { name: 'confirmDispatch', input: input({}, []) },
            ].map((a) => ({ extension: 'operations/traceability', ...a })),
          }
        : {
            collections: [
              {
                name: 'trace_dispatches',
                fields: [{ name: 'customer_name', type: 'text' }],
              },
            ],
          },
    post,
  },
  dataApi: { list },
}));

const { default: Screen } = await import('./TraceabilityScannerScreen.svelte');

const scanLot = () => post.mock.calls.filter(([url]) => String(url).endsWith('/scanLot'));
async function see(text: string) {
  frame.text = text;
  await frame.run();
}
async function opened() {
  render(Screen, { params: {} });
  await waitFor(() => expect(open).toHaveBeenCalled());
  await waitFor(() => expect(String(frame.run)).toContain('readFrame'));
}

beforeEach(() => {
  Object.defineProperty(navigator, 'mediaDevices', { value: {}, configurable: true });
  open.mockResolvedValue({ stop, readFrame: async () => frame.text });
  list.mockResolvedValue({ records: [], pagination: { total: 0 } });
  post.mockResolvedValue({
    result: { item_name: 'Flour', lot_number: 'L-1', quantity_remaining: 40, unit: 'kg' },
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe('TraceabilityScannerScreen', () => {
  test('its lot view is a valid view/2 document', () => {
    const r = validateView({ spec: 'zveltio.view/2', id: 'scan', ...LOT_VIEW });
    expect(r.ok ? [] : r.issues).toEqual([]);
  });

  test('a scanned label shows its lot, closes the camera, and is looked up once', async () => {
    await opened();
    await Promise.all([see(LOT), see(LOT), see(LOT)]);
    await screen.findByText('Flour');
    expect(scanLot()).toEqual([['/ext/operations/traceability/actions/scanLot', { lot_id: LOT }]]);
    expect(screen.getByTestId('scanned-lot').textContent).toContain('40 kg');
    expect(stop).toHaveBeenCalledTimes(1);
    // Its waiting dispatches, and only its own.
    await waitFor(() =>
      expect(list).toHaveBeenCalledWith(
        'trace_dispatches',
        expect.objectContaining({
          filter: JSON.stringify({ lot_id: { eq: LOT }, status: { eq: 'pending' } }),
        }),
      ),
    );
  }, 60_000);

  test('an action runs on the scanned lot, and a lot it used up is offered no more', async () => {
    await opened();
    await see(LOT);
    await fireEvent.click(await screen.findByRole('button', { name: 'Direct dispatch' }));
    const name = await waitFor(() => {
      const el = document.querySelector<HTMLInputElement>('dialog input, [role="dialog"] input');
      expect(el).not.toBeNull();
      return el as HTMLInputElement;
    });
    await fireEvent.input(name, { target: { value: 'Bakery' } });
    post.mockImplementation(async (url: string) => {
      if (url.endsWith('/scanLot')) throw new Error('The lot is exhausted, not available.');
      return { result: {} };
    });
    await fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
    await waitFor(() =>
      expect(post).toHaveBeenCalledWith(
        '/ext/operations/traceability/actions/directDispatch',
        expect.objectContaining({ lot_id: LOT, customer_name: 'Bakery' }),
      ),
    );
    const notice = await screen.findByText('The lot is exhausted, not available.');
    expect(notice.className).toContain('alert-info');
    expect(screen.queryByTestId('scanned-lot')).toBeNull();
  }, 60_000);

  test('a code that is not a lot id asks the engine nothing', async () => {
    await opened();
    await see('https://example.com');
    await screen.findByText('This QR code is not a lot label.');
    expect(scanLot()).toEqual([]);
  });

  test('a refused label is tried again only after it left the view', async () => {
    await opened();
    post.mockRejectedValue(new Error('No such lot.'));
    await see(LOT);
    await screen.findByText('No such lot.');
    await see(LOT);
    expect(scanLot()).toHaveLength(1);
    vi.useFakeTimers({ now: Date.now() + 5000, toFake: ['Date'] });
    await see(LOT);
    expect(scanLot()).toHaveLength(2);
  });

  test('says why there is no camera, and a lot is picked by hand', async () => {
    open.mockRejectedValue(Object.assign(new Error(), { name: 'NotAllowedError' }));
    list.mockResolvedValue({
      records: [{ id: LOT, name: 'L-1' }],
      pagination: { total: 1 },
    });
    render(Screen, { params: {} });
    await screen.findByText(/The camera is blocked/);
    await fireEvent.focus(screen.getByLabelText('Or find the lot by its number'));
    await fireEvent.click(await screen.findByRole('button', { name: 'L-1' }));
    await screen.findByText('Flour');
  });

  test('over plain http it says the camera needs https', async () => {
    Object.defineProperty(navigator, 'mediaDevices', { value: undefined, configurable: true });
    open.mockRejectedValue(new TypeError('undefined'));
    render(Screen, { params: {} });
    await screen.findByText(/only to a site opened over https/);
  });

  test('a camera granted after the page was left is closed', async () => {
    let grant = (_: unknown) => {};
    open.mockReturnValue(new Promise((r) => (grant = r)));
    const { unmount } = render(Screen, { params: {} });
    await waitFor(() => expect(open).toHaveBeenCalled());
    unmount();
    grant({ stop, readFrame: async () => undefined });
    await waitFor(() => expect(stop).toHaveBeenCalledTimes(1));
  });
});
