/**
 * Adding a first second factor where it is needed, not on another page.
 *
 * The engine refuses a configuration change from an account that has neither a
 * passkey nor an authenticator app. On a new instance that is the first thing an
 * administrator does, so the refusal opens `EnrollDialog` (mounted once in the
 * admin layout), and what they were doing goes on once the account has a factor.
 */
let waiting = $state<PromiseWithResolvers<boolean> | null>(null);
let mounted = false;

export const enroll = {
  get open() {
    return waiting !== null;
  },

  /** The layout that draws the dialog says so; without one, nobody could answer it. */
  mount(): () => void {
    mounted = true;
    return () => {
      mounted = false;
      this.answer(false);
    };
  },

  /** True once the account has a factor; false when the person closed the dialog. */
  ask(): Promise<boolean> {
    if (!mounted) return Promise.resolve(false);
    waiting ??= Promise.withResolvers<boolean>();
    return waiting.promise;
  },

  answer(added: boolean): void {
    waiting?.resolve(added);
    waiting = null;
  },
};
