import path from 'node:path';
import { BASE_PATH } from '../../data/curriculum';

export function resolveDocLink(currentDocPath: string, rawHref: string): string {
  if (!rawHref || /^(https?:|mailto:|tel:|#)/i.test(rawHref)) {
    return rawHref;
  }

  const [pathPart, hashPart] = rawHref.split('#');
  if (!pathPart || !pathPart.endsWith('.md')) {
    return rawHref;
  }

  const currentDir = path.posix.dirname(currentDocPath);
  const resolvedMd = path.posix.normalize(
    currentDir === '.' ? pathPart : `${currentDir}/${pathPart}`
  );

  let routePath: string;
  if (resolvedMd === 'index.md') {
    routePath = `${BASE_PATH}/`;
  } else if (resolvedMd.endsWith('/index.md')) {
    const slug = resolvedMd.slice(0, -'/index.md'.length);
    routePath = `${BASE_PATH}/${slug}/`;
  } else {
    const slug = resolvedMd.slice(0, -'.md'.length);
    routePath = `${BASE_PATH}/${slug}/`;
  }

  return hashPart ? `${routePath}#${hashPart}` : routePath;
}
