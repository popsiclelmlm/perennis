// 工具参数校验用的 JSON Schema 子集。为了默认拒绝，注册时遇到不认识的关键字直接报错，
// 而不是忽略它（被忽略的约束等于悄悄放宽）。
import type { JsonValue } from '@perennis/protocol';

const annotations = new Set(['description', 'title', 'default', 'examples', '$comment']);
const keywords = new Set([
  'type', 'properties', 'required', 'additionalProperties', 'enum', 'const', 'minimum', 'maximum',
  'exclusiveMinimum', 'exclusiveMaximum', 'minLength', 'maxLength', 'pattern', 'items', 'minItems', 'maxItems',
]);
const types = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']);

type Schema = { [key: string]: JsonValue };

function isObject(value: unknown): value is Schema {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 检查 schema 本身只用了支持的关键字，不合格时抛出带路径的错误 */
export function assertSupportedSchema(schema: unknown, path = '$'): void {
  if (!isObject(schema)) throw new Error(`Schema at ${path} must be an object`);
  for (const [key, value] of Object.entries(schema)) {
    if (annotations.has(key)) continue;
    if (!keywords.has(key)) throw new Error(`Unsupported JSON Schema keyword ${key} at ${path}`);
    switch (key) {
      case 'type':
        if (typeof value !== 'string' || !types.has(value)) throw new Error(`Unsupported type at ${path}`);
        break;
      case 'properties':
        if (!isObject(value)) throw new Error(`properties at ${path} must be an object`);
        for (const [name, child] of Object.entries(value)) assertSupportedSchema(child, `${path}.${name}`);
        break;
      case 'items':
        assertSupportedSchema(value, `${path}[]`);
        break;
      case 'required':
        if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
          throw new Error(`required at ${path} must be a string array`);
        }
        break;
      case 'additionalProperties':
        if (typeof value !== 'boolean') throw new Error(`additionalProperties at ${path} must be a boolean`);
        break;
      case 'enum':
        if (!Array.isArray(value)) throw new Error(`enum at ${path} must be an array`);
        break;
      case 'pattern':
        if (typeof value !== 'string') throw new Error(`pattern at ${path} must be a string`);
        new RegExp(value, 'u');
        break;
      case 'const':
        break;
      default:
        if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`${key} at ${path} must be a number`);
    }
  }
}

function typeOf(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function equal(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

/** 校验 value；合格返回 undefined，否则返回第一处错误（带路径） */
export function validateJson(schema: Schema, value: unknown, path = '$'): string | undefined {
  const type = schema.type;
  if (typeof type === 'string') {
    const actual = typeOf(value);
    const ok = type === 'integer' ? Number.isInteger(value) : type === 'number' ? actual === 'number' && Number.isFinite(value) : actual === type;
    if (!ok) return `${path} must be ${type}`;
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((item) => equal(item, value))) return `${path} is not an allowed value`;
  if ('const' in schema && !equal(schema.const, value)) return `${path} must equal the constant`;
  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) return `${path} is below the minimum`;
    if (typeof schema.maximum === 'number' && value > schema.maximum) return `${path} is above the maximum`;
    if (typeof schema.exclusiveMinimum === 'number' && value <= schema.exclusiveMinimum) return `${path} is below the minimum`;
    if (typeof schema.exclusiveMaximum === 'number' && value >= schema.exclusiveMaximum) return `${path} is above the maximum`;
  }
  if (typeof value === 'string') {
    const length = [...value].length;
    if (typeof schema.minLength === 'number' && length < schema.minLength) return `${path} is too short`;
    if (typeof schema.maxLength === 'number' && length > schema.maxLength) return `${path} is too long`;
    if (typeof schema.pattern === 'string' && !new RegExp(schema.pattern, 'u').test(value)) return `${path} does not match the pattern`;
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) return `${path} has too few items`;
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) return `${path} has too many items`;
    if (isObject(schema.items)) {
      for (const [index, item] of value.entries()) {
        const error = validateJson(schema.items, item, `${path}[${index}]`);
        if (error) return error;
      }
    }
  }
  if (isObject(value)) {
    const properties = isObject(schema.properties) ? schema.properties : {};
    for (const name of Array.isArray(schema.required) ? schema.required : []) {
      if (typeof name === 'string' && !Object.hasOwn(value, name)) return `${path}.${name} is required`;
    }
    for (const [name, item] of Object.entries(value)) {
      const child = properties[name];
      if (isObject(child)) {
        const error = validateJson(child, item, `${path}.${name}`);
        if (error) return error;
      } else if (schema.additionalProperties === false) {
        return `${path}.${name} is not allowed`;
      }
    }
  }
  return undefined;
}
