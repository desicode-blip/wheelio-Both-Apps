// node --import ./python-parity/loader.mjs: tests that import functions/src/service.mjs
// get python-parity/service-shim.mjs instead (the shim itself still reaches the
// real Node module through the "?node" suffix).
import {register} from 'node:module';

const shim = new URL('./service-shim.mjs', import.meta.url).href;
register('data:text/javascript,' + encodeURIComponent(`
export async function resolve(specifier, context, next) {
  if (specifier.endsWith('/functions/src/service.mjs') && !context.parentURL?.endsWith('/python-parity/service-shim.mjs') && !context.parentURL?.includes('/functions/src/'))
    return next(${JSON.stringify(shim)}, context);
  if (specifier.endsWith('service.mjs?node')) return next(specifier.replace('?node', ''), context);
  return next(specifier, context);
}`));
