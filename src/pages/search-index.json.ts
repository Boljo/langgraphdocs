import type { APIRoute } from 'astro';
import { getAllPageRoutes } from '../data/curriculum';
import { compileDocPage, type SearchEntry } from '../lib/markdown/pipeline';

export const GET: APIRoute = async () => {
  const routes = getAllPageRoutes();
  const allEntries: SearchEntry[] = [];

  for (const route of routes) {
    const compiled = await compileDocPage(route);
    allEntries.push(...compiled.searchEntries);
  }

  return new Response(JSON.stringify(allEntries), {
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
    },
  });
};
