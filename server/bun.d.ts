declare module "bun:sqlite" {
  export type SQLQueryBindings =
    | string
    | bigint
    | number
    | boolean
    | Uint8Array
    | null
    | Record<string, string | bigint | number | boolean | Uint8Array | null>;

  export interface Changes {
    changes: number;
    lastInsertRowid: number | bigint;
  }

  export class Statement<ReturnType = unknown, ParamsType extends SQLQueryBindings[] = SQLQueryBindings[]> {
    all(...params: ParamsType): ReturnType[];
    get(...params: ParamsType): ReturnType | null;
    run(...params: ParamsType): Changes;
    values(...params: ParamsType): unknown[][];
    finalize(): void;
  }

  export class Database {
    constructor(
      filename?: string,
      options?:
        | number
        | {
            readonly?: boolean;
            create?: boolean;
            readwrite?: boolean;
            strict?: boolean;
          },
    );
    exec(sql: string): this;
    run(sql: string, ...params: SQLQueryBindings[]): Changes;
    query<ReturnType = unknown, ParamsType extends SQLQueryBindings[] = SQLQueryBindings[]>(
      sql: string,
    ): Statement<ReturnType, ParamsType>;
    prepare<ReturnType = unknown, ParamsType extends SQLQueryBindings[] = SQLQueryBindings[]>(
      sql: string,
    ): Statement<ReturnType, ParamsType>;
    transaction<Args extends unknown[], Result>(
      fn: (...args: Args) => Result,
    ): ((...args: Args) => Result) & { immediate(...args: Args): Result };
    close(throwOnError?: boolean): void;
  }
}

declare module "bun:test" {
  export function describe(label: string, fn: () => void | Promise<void>): void;
  export function test(label: string, fn: () => void | Promise<void>): void;
  export function it(label: string, fn: () => void | Promise<void>): void;
  export function beforeEach(fn: () => void | Promise<void>): void;
  export function afterEach(fn: () => void | Promise<void>): void;
  export function beforeAll(fn: () => void | Promise<void>): void;
  export function afterAll(fn: () => void | Promise<void>): void;

  export interface Matchers<T> {
    toBe(expected: unknown): void;
    toEqual(expected: unknown): void;
    toStrictEqual(expected: unknown): void;
    toBeCloseTo(expected: number, numDigits?: number): void;
    toBeGreaterThan(expected: number): void;
    toBeGreaterThanOrEqual(expected: number): void;
    toBeLessThan(expected: number): void;
    toBeLessThanOrEqual(expected: number): void;
    toBeTruthy(): void;
    toBeFalsy(): void;
    toBeNull(): void;
    toBeUndefined(): void;
    toBeDefined(): void;
    toContain(expected: unknown): void;
    toHaveLength(expected: number): void;
    toMatch(expected: string | RegExp): void;
    toThrow(expected?: string | RegExp | Error | (abstract new (...args: never[]) => Error)): void;
    not: Matchers<T>;
  }

  export function expect<T>(actual: T): Matchers<T>;
}
