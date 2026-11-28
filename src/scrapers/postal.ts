import moment, { type Moment } from 'moment';
import { type HTTPResponse, type Page } from 'puppeteer';
import { SHEKEL_CURRENCY } from '../constants';
import { getDebug } from '../helpers/debug';
import { waitUntilElementFound } from '../helpers/elements-interactions';
import { filterOldTransactions, getRawTransaction } from '../helpers/transactions';
import { TransactionStatuses, TransactionTypes, type Transaction, type TransactionsAccount } from '../transactions';
import { BaseScraperWithBrowser, LoginResults, type PossibleLoginResults } from './base-scraper-with-browser';
import { ScraperErrorTypes } from './errors';
import { type ScraperOptions, type ScraperScrapingResult } from './interface';

const debug = getDebug('postal');

const BASE_URL = 'https://www.postalfinance.co.il';
const LOGIN_URL = `${BASE_URL}/#/Login`;
const SERVICES_URL = `${BASE_URL}/PostBank.WebBanking.UI.Ajax.Services`;
const SEARCH_MOVEMENT_URL = `${SERVICES_URL}.HomePage.jsonp/SearchMovement`;
const LOGOUT_URL = `${SERVICES_URL}.Login.jsonp/Logout`;
const NEW_ENTER_URL_PATTERN = /Services\.Login\.jsonp\/NewEnter/i;

const USERNAME_SELECTOR = 'input[name="userName"]';
const PASSWORD_SELECTOR = 'input[name="password"]';

const MAX_HISTORY_YEARS = 1;
const CHUNK_DAYS = 90;
const LOGIN_RESPONSE_TIMEOUT = 30000;

interface ScrapedMovement {
  ActionDate: string;
  ErechDate: string;
  CreditSum: number | null;
  DebitSum: number | null;
  Reference: number | string | null;
  Description: string | null;
  Balance: number | null;
}

interface SearchMovementResponse {
  Error: number;
  Movements: ScrapedMovement[] | null;
}

interface LoginResponse {
  ApplicationSessionID?: string;
  accountNumber?: string | number;
}

interface Session {
  sessionId: string;
  accountNumber: string;
}

type ScraperSpecificCredentials = { username: string; password: string };

// The site answers both plain JSON and JSONP-style `callback({...})` bodies.
function parseServiceBody<T>(text: string): T {
  const trimmed = text.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    return JSON.parse(trimmed);
  }
  const start = trimmed.indexOf('(');
  const end = trimmed.lastIndexOf(')');
  return JSON.parse(trimmed.slice(start + 1, end));
}

async function postWithinPage<T>(page: Page, url: string, data: object, session: Session): Promise<T> {
  const [text, status] = await page.evaluate(
    async (innerUrl: string, body: string, sessionId: string, accountNumber: string) => {
      const response = await fetch(innerUrl, {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json;charset=UTF-8',
          ApplicationSessionID: sessionId,
          sessionAcount: accountNumber,
        },
        body,
      });
      return [await response.text(), response.status] as const;
    },
    url,
    JSON.stringify(data),
    session.sessionId,
    session.accountNumber,
  );

  if (status !== 200) {
    throw new Error(`postal: ${url} returned status ${status}`);
  }
  return parseServiceBody<T>(text);
}

function cleanText(text: string | null) {
  // descriptions arrive wrapped in RTL/LTR marks
  return (text || '').replace(/[‎‏]/g, '').trim();
}

function convertTransactions(movements: ScrapedMovement[], options: ScraperOptions): Transaction[] {
  return movements.map(movement => {
    const amount = (movement.CreditSum || 0) - (movement.DebitSum || 0);
    const txn: Transaction = {
      type: TransactionTypes.Normal,
      status: TransactionStatuses.Completed,
      identifier: movement.Reference ?? undefined,
      date: moment(movement.ActionDate).toISOString(),
      processedDate: moment(movement.ErechDate || movement.ActionDate).toISOString(),
      originalAmount: amount,
      originalCurrency: SHEKEL_CURRENCY,
      chargedAmount: amount,
      chargedCurrency: SHEKEL_CURRENCY,
      description: cleanText(movement.Description),
      memo: '',
    };
    if (options.includeRawTransaction) {
      txn.rawTransaction = getRawTransaction(movement);
    }
    return txn;
  });
}

function getLatestBalance(movements: ScrapedMovement[]) {
  let latest: ScrapedMovement | undefined;
  for (const movement of movements) {
    if (movement.Balance != null && (!latest || movement.ActionDate >= latest.ActionDate)) {
      latest = movement;
    }
  }
  return latest?.Balance ?? undefined;
}

function getDateChunks(startMoment: Moment) {
  const chunks: { from: Moment; until: Moment }[] = [];
  const end = moment().endOf('day');
  let from = startMoment.clone().startOf('day');
  while (from.isBefore(end)) {
    const until = moment.min(
      from
        .clone()
        .add(CHUNK_DAYS - 1, 'days')
        .endOf('day'),
      end,
    );
    chunks.push({ from, until });
    from = until.clone().add(1, 'day').startOf('day');
  }
  return chunks;
}

function getPossibleLoginResults(): PossibleLoginResults {
  return {
    [LoginResults.Success]: [/#\/MyAccount/i],
    [LoginResults.ChangePassword]: [/#\/(ChangePassword|CreatePassword)/i],
    [LoginResults.InvalidPassword]: [/#\/Login/i],
  };
}

class PostalScraper extends BaseScraperWithBrowser<ScraperSpecificCredentials> {
  private loginResponse?: Promise<HTTPResponse>;

  private session?: Session;

  getLoginOptions(credentials: ScraperSpecificCredentials) {
    return {
      loginUrl: LOGIN_URL,
      waitUntil: 'networkidle2' as const,
      checkReadiness: () => waitUntilElementFound(this.page, USERNAME_SELECTOR, true),
      preAction: () => {
        // start listening before submit so the login response is not missed
        this.loginResponse = this.page.waitForResponse(res => NEW_ENTER_URL_PATTERN.test(res.url()), {
          timeout: LOGIN_RESPONSE_TIMEOUT,
        });
        return Promise.resolve();
      },
      fields: [
        { selector: USERNAME_SELECTOR, value: credentials.username },
        { selector: PASSWORD_SELECTOR, value: credentials.password },
      ],
      submitButtonSelector: async () => {
        await this.page.focus(PASSWORD_SELECTOR);
        await this.page.keyboard.press('Enter');
      },
      postAction: async () => {
        await this.captureSession();
        // the app routes client-side after login; give it a moment to leave #/Login
        await this.page
          .waitForFunction(() => !/#\/Login/i.test(window.location.hash), { timeout: 10000 })
          .catch(() => debug('still on the login route after submit'));
      },
      possibleResults: getPossibleLoginResults(),
    };
  }

  private async captureSession() {
    try {
      const response = await this.loginResponse;
      const body = response ? parseServiceBody<LoginResponse>(await response.text()) : null;
      if (body?.ApplicationSessionID && body.accountNumber != null) {
        this.session = { sessionId: body.ApplicationSessionID, accountNumber: String(body.accountNumber) };
      }
    } catch (e) {
      debug(`failed to read login response: ${(e as Error).message}`);
    }
  }

  async fetchData(): Promise<ScraperScrapingResult> {
    if (!this.session) {
      return {
        success: false,
        errorType: ScraperErrorTypes.General,
        errorMessage: 'postal: login session was not found',
      };
    }

    const defaultStartMoment = moment().subtract(MAX_HISTORY_YEARS, 'years');
    const startMoment = moment.max(defaultStartMoment, moment(this.options.startDate));

    const movements: ScrapedMovement[] = [];
    for (const { from, until } of getDateChunks(startMoment)) {
      debug(`fetch movements ${from.format('YYYY-MM-DD')} - ${until.format('YYYY-MM-DD')}`);
      const result = await postWithinPage<SearchMovementResponse>(
        this.page,
        SEARCH_MOVEMENT_URL,
        { FromDate: from.toDate(), UntilDate: until.toDate(), AccountNumber: this.session.accountNumber },
        this.session,
      );
      if (result.Error !== 0) {
        throw new Error(`postal: SearchMovement failed with error code ${result.Error}`);
      }
      // dates go out as UTC instants, so the server may include the day before `from`;
      // keep each chunk to its own days so adjacent chunks never return the same movement
      const chunkMovements = (result.Movements || []).filter(movement =>
        moment(movement.ActionDate).isBetween(from, until, 'day', '[]'),
      );
      debug(
        `got ${chunkMovements.length} movements (${(result.Movements?.length ?? 0) - chunkMovements.length} outside range)`,
      );
      movements.push(...chunkMovements);
    }
    debug(`fetched ${movements.length} movements`);

    const txns = convertTransactions(movements, this.options);
    const account: TransactionsAccount = {
      accountNumber: this.session.accountNumber,
      balance: getLatestBalance(movements),
      txns:
        (this.options.outputData?.enableTransactionsFilterByDate ?? true)
          ? filterOldTransactions(txns, startMoment, false)
          : txns,
    };

    await this.logout();

    return { success: true, accounts: [account] };
  }

  private async logout() {
    if (!this.session) return;
    try {
      await postWithinPage(this.page, LOGOUT_URL, {}, this.session);
    } catch (e) {
      debug(`logout failed: ${(e as Error).message}`);
    }
  }
}

export default PostalScraper;
