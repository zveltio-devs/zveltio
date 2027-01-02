import { total } from './_shared/total';

export default async function handler(
  request: { body: { lines: { price: number }[] } },
  env: Record<string, string>,
) {
  console.log('adding');
  return { status: 200, body: { total: total(request.body.lines), greeting: env.GREETING } };
}
