/** The wording of the account mails: complete in each language, and what may replace it. */
import { describe, expect, it } from 'bun:test';
import {
  accountMailCatalogue,
  accountMailProblem,
  mailLanguage,
  renderAccountMail,
} from '../../lib/account-mail.js';
import { MAIL_LANGUAGES } from '../../lib/account-mail-texts.js';
import { browserWords } from '../../lib/known-browser.js';

describe('account mails', () => {
  it('each default would be accepted as a replacement, in every language', () => {
    for (const { id, texts } of accountMailCatalogue()) {
      expect(Object.keys(texts).sort()).toEqual([...MAIL_LANGUAGES].sort());
      expect(accountMailProblem({ [id]: texts })).toBeNull();
    }
  });

  it('refuses a text that would send nobody anywhere, or that it cannot fill', () => {
    const reset = (subject: string, body: string) =>
      accountMailProblem({ reset_password: { ro: { subject, body } } });
    expect(reset('Parola', 'Deschide {link}')).toBeNull();
    expect(reset('Parola', 'Deschide linkul')).toContain('is missing {link}');
    expect(reset('Parola', '{link} {name}')).toContain('unknown placeholder {name}');
    expect(reset('{link}', '{link}')).toContain('in the subject');
    expect(reset('a\nBcc: x@y.z', '{link}')).toContain('more than one line');
    expect(reset('', '{link}')).toContain('needs a subject');
    expect(accountMailProblem({ nope: {} })).toContain('no mail "nope"');
    expect(accountMailProblem({ reset_password: { xx: {} } })).toContain('unknown language "xx"');
    expect(accountMailProblem([])).toContain('must be an object');
    expect(accountMailProblem(null)).toBeNull();
  });

  it('fills once: a value that holds a placeholder stays as it is', () => {
    const mail = renderAccountMail(
      { subject: 'For {site}', body: 'Hi {email}\nyou\n\n{link}' },
      { site: 'A\nB', email: '{link}', link: 'https://x.test/' },
    );
    expect(mail.subject).toBe('For A B');
    expect(mail.text).toBe('Hi {link}\nyou\n\nhttps://x.test/');
    expect(mail.html).toBe(
      '<p>Hi {link}<br>you</p>\n<p><a href="https://x.test/">https://x.test/</a></p>',
    );
  });

  it('reads a language however it is written', () => {
    expect(['ro', 'ro_RO', 'RO-ro', 'xx', '', null].map(mailLanguage)).toEqual([
      'ro',
      'ro',
      'ro',
      null,
      null,
      null,
    ]);
  });

  it('says a browser in its own words, never the client’s', () => {
    expect(
      browserWords('Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0'),
    ).toBe('Firefox · Linux');
    expect(
      browserWords(
        'Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/140.0 Safari/537.36 Edg/140.0',
      ),
    ).toBe('Edge · Windows');
    expect(browserWords('visit https://evil.example')).toBe('?');
  });
});
