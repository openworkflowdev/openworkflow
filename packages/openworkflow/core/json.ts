export type JsonPrimitive = string | number | boolean | null;
export type JsonValue =
  JsonPrimitive | Array<JsonValue> | { [key: string]: JsonValue };
