// @ts-nocheck
/// <reference types="vite/client" />
import { server } from 'fumadocs-mdx/runtime/server';
import type * as Config from '../source.config';

const create = server<typeof Config, import("fumadocs-mdx/runtime/types").InternalTypeConfig & {
  DocData: {
  }
}>();

export const docs = await create.docs("docs", "../../docs", import.meta.glob(["./**/{*.{json,yaml},meta{,.*}.{js,ts}}"], {
  "base": "./../../../docs",
  "query": "?collection=docs",
  "import": "default",
  "eager": true
}), import.meta.glob(["./**/*.mdx"], {
  "base": "./../../../docs",
  "query": "?collection=docs",
  "eager": true
}));