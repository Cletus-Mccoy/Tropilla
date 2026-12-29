// SPDX-License-Identifier: Apache-2.0
import nodeTest, { after, type TestContext, type TestOptions } from 'node:test';

/**
 * What every test file uses for time. A test waits for the thing it needs (`until`), not for a number of milliseconds; a limit only says
 * when to give up, so it is generous, and longer on CI, where other jobs share the machine. A test that hangs fails by name within a minute
 * (four on CI) instead of holding the run until the job is killed.
 * TEST_TIME_FACTOR=<n> sets the multiplier by hand.
 */
export const factor = Number(process.env.TEST_TIME_FACTOR) || (process.env.CI ? 4 : 1);

/** A limit of `ms` on a quiet machine, longer on CI. */
export const limit = (ms: number) => ms * factor;

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Wait until `f` is true. Gives up after `ms` (see `limit`), naming what it waited for. */
export async function until(f: () => unknown, what = 'the expected state', ms = 10_000): Promise<void> {
  const end = Date.now() + limit(ms);
  while (!(await f())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

type Fn = (t: TestContext) => unknown;
/** `test` of node:test with a time limit by default. Tests that really take long, such as the browser tests, pass their own `timeout`. */
export function test(name: string, fn: Fn): Promise<void>;
export function test(name: string, options: TestOptions, fn: Fn): Promise<void>;
export function test(name: string, a: TestOptions | Fn, b?: Fn): Promise<void> {
  const [options, fn] = typeof a === 'function' ? [{}, a] : [a, b!];
  return nodeTest(name, { timeout: limit(60_000), ...options }, fn as never);
}

// What is still open once the tests are over (the server of a test cut off by its limit, a timer of 30 s) must not keep the file from ending.
// The outcome of the tests stays what it was: process.exit() keeps the exit code the test runner sets.
after(() => { setTimeout(() => process.exit(), 2000).unref(); });
