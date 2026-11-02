import type { operations as CloudOperations } from "./generated/cloud.js";
import type { operations as HetznerOperations } from "./generated/hetzner.js";
import type { operations as RobotOperations } from "./generated/robot.js";

export type Operations = CloudOperations & HetznerOperations & RobotOperations;
export type OperationId = keyof Operations & string;

type Params<O extends OperationId> = Operations[O]["parameters"];
type Present<T> = [Exclude<T, undefined>] extends [never] ? false : true;
type BodyOf<B> = B extends { content: infer C } ? C[keyof C] : never;

type PathArgs<O extends OperationId> =
  Params<O> extends { path: infer P } ? (Present<P> extends true ? { path: P } : unknown) : unknown;

type QueryArgs<O extends OperationId> =
  Params<O> extends { query: infer Q }
    ? Present<Q> extends true
      ? { query: Q }
      : unknown
    : Params<O> extends { query?: infer Q }
      ? Present<Q> extends true
        ? { query?: Exclude<Q, undefined> }
        : unknown
      : unknown;

type BodyArgs<O extends OperationId> = Operations[O] extends { requestBody: infer B }
  ? Present<B> extends true
    ? { body: BodyOf<B> }
    : unknown
  : Operations[O] extends { requestBody?: infer B }
    ? Present<B> extends true
      ? { body?: BodyOf<Exclude<B, undefined>> }
      : unknown
    : unknown;

/** Typed arguments of an operation: `{ path, query, body }` as defined by the spec. */
export type CallArgs<O extends OperationId> = PathArgs<O> & QueryArgs<O> & BodyArgs<O>;

type Json<R> = R extends { content: { "application/json": infer C } } ? C : undefined;
type Responses<O extends OperationId> = Operations[O]["responses"];

/** Typed JSON result of an operation (first documented 2xx response). */
export type CallResult<O extends OperationId> =
  Responses<O> extends { 200: infer R }
    ? Json<R>
    : Responses<O> extends { 201: infer R }
      ? Json<R>
      : Responses<O> extends { 202: infer R }
        ? Json<R>
        : undefined;
