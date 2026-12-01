import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  ANALYSIS_MAX_BYTES,
  RECOMMENDATIONS,
  AnalysisImportError,
  createAnalysisRequest,
  validateAnalysisFile,
} from './upstream-analysis-contract';

const sha = 'a'.repeat(40);
const revision = 'b'.repeat(40);
const now = Date.UTC(2026, 11, 5);
const request = createAnalysisRequest('2026-11-28', revision, [sha], now);
const card = {
  upstreamShas: [sha],
  titleRu: 'Проверка долгов',
  descriptionRu: 'Описание',
  billokStateRu: 'Нужна проверка',
  evidenceRu: '-',
  benefitRu: 'Сохранение истории',
  risksRu: '-',
  componentsRu: 'Группы',
  migrationRu: '-',
  recommendation: 'analyze',
  recommendationReasonRu: 'Требуется проверка',
};
const document = {
  schemaVersion: 1,
  documentType: 'billok-upstream-analysis',
  requestId: request.requestId,
  releaseId: request.releaseId,
  billokSha: revision,
  items: [card],
};
const encode = (value: unknown) => Buffer.from(JSON.stringify(value));
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const valid = encode(document);
const validate = (bytes: Uint8Array) => validateAnalysisFile(bytes, hash(bytes), request, revision, now);
const reject = (bytes: Uint8Array, code: AnalysisImportError['code'] = 'FORMAT') => {
  expect(() => validate(bytes)).toThrow(new AnalysisImportError(code));
};
describe('строгий контракт анализа ShareTab', () => {
  it('принимает только полный документ с независимым хешем', () => {
    expect(validate(valid)).toMatchObject({ ...document, sha256: hash(valid) });
    expect(() => validateAnalysisFile(valid, '0'.repeat(64), request, revision, now)).toThrow('HASH');
    expect(() => validateAnalysisFile(valid, '', request, revision, now)).toThrow('HASH');
    expect(() =>
      validateAnalysisFile(Buffer.concat([valid, Buffer.from(' ')]), hash(valid), request, revision, now),
    ).toThrow('HASH');
  });
  it.each(RECOMMENDATIONS)('принимает допустимую рекомендацию %s без изменения остальных полей', (recommendation) => {
    expect(validate(encode({ ...document, items: [{ ...card, recommendation }] })).items[0]).toEqual({
      ...card,
      recommendation,
    });
  });
  it('проверяет эталонный файл и соответствие порядку опубликованной схемы', () => {
    const bytes = readFileSync('docs/upstream-analysis-v1.example.json');
    const example = JSON.parse(bytes.toString('utf8'));
    const schema = JSON.parse(readFileSync('docs/upstream-analysis-v1.schema.json', 'utf8'));
    expect(Object.keys(example)).toEqual(schema.required);
    expect(Object.keys(example.items[0])).toEqual(schema.properties.items.items.required);
    expect(schema.properties.items.items.properties.recommendation.enum).toEqual([...RECOMMENDATIONS]);
    const fixtureRequest = { ...createAnalysisRequest('initial', revision, [sha], now), requestId: example.requestId };
    expect(validateAnalysisFile(bytes, hash(bytes), fixtureRequest, revision, now).items).toEqual(example.items);
    expect(() => createAnalysisRequest('2026-12-04', revision, [sha], now)).toThrow('REQUEST');
    expect(() => createAnalysisRequest('2026-02-31', revision, [sha], now)).toThrow('REQUEST');
  });
  it('разрешает форматирование без изменения порядка полей', () => {
    expect(validate(Buffer.from(JSON.stringify(document, null, 2) + '\n')).items).toEqual([card]);
  });
  it.each([
    [
      'перестановка',
      JSON.stringify(document).replace(
        '"schemaVersion":1,"documentType":"billok-upstream-analysis"',
        '"documentType":"billok-upstream-analysis","schemaVersion":1',
      ),
    ],
    ['повтор', JSON.stringify(document).replace('"schemaVersion":1', '"schemaVersion":1,"schemaVersion":1')],
    ['лишнее поле', JSON.stringify({ ...document, command: 'не исполнять' })],
    ['экранированный ключ', JSON.stringify(document).replace('"schemaVersion"', '"\\u0073chemaVersion"')],
    ['неизвестная версия', JSON.stringify({ ...document, schemaVersion: 2 })],
    ['другой тип', JSON.stringify({ ...document, documentType: 'billok-decisions' })],
    ['неверный тип версии', JSON.stringify({ ...document, schemaVersion: '1' })],
    ['пропуск', JSON.stringify({ ...document, items: [{ ...card, evidenceRu: undefined }] })],
    ['поле решения', JSON.stringify({ ...document, items: [{ ...card, decision: 'accept' }] })],
    ['неизвестное поле объекта', JSON.stringify(document).replace('"titleRu":', '"__proto__":{},"titleRu":')],
    [
      'дубликат внутри карточки',
      JSON.stringify(document).replace('"evidenceRu":"-"', '"evidenceRu":"-","evidenceRu":"-"'),
    ],
    [
      'перестановка в карточке',
      JSON.stringify(document).replace(
        '"evidenceRu":"-","benefitRu":"Сохранение истории"',
        '"benefitRu":"Сохранение истории","evidenceRu":"-"',
      ),
    ],
    ['лишние данные', JSON.stringify(document) + '{}'],
    ['пустой список', JSON.stringify({ ...document, items: [] })],
    ['нет SHA', JSON.stringify({ ...document, items: [{ ...card, upstreamShas: [] }] })],
  ])('отклоняет %s даже при совпадающем хеше', (_name, text) => reject(Buffer.from(text)));
  it.each(['', ' ', null, {}, '-'])('отклоняет неверное название %j', (titleRu) => {
    reject(encode({ ...document, items: [{ ...card, titleRu }] }));
  });
  it.each(['', ' ', null, ' - ', '—', '–', '−', '\u200b', [], 0])(
    'не допускает пустое значение %j вместо дефиса',
    (evidenceRu) => {
      reject(encode({ ...document, items: [{ ...card, evidenceRu }] }));
    },
  );
  it('не интерпретирует строки как код, разметку или решение', () => {
    const text = '<script>alert(1)</script>\nSELECT 1; {{text}}';
    expect(validate(encode({ ...document, items: [{ ...card, evidenceRu: text }] })).items[0]?.evidenceRu).toBe(text);
  });
  it('отклоняет неизвестные, отсутствующие и повторные SHA', () => {
    reject(encode({ ...document, items: [{ ...card, upstreamShas: ['c'.repeat(40)] }] }), 'SHA_SET');
    reject(encode({ ...document, items: [card, card] }), 'SHA_SET');
    const req = createAnalysisRequest(request.releaseId, revision, [sha, 'c'.repeat(40)], now);
    const bytes = encode({ ...document, requestId: req.requestId });
    expect(() => validateAnalysisFile(bytes, hash(bytes), req, revision, now)).toThrow('SHA_SET');
  });
  it('проверяет запрос, выпуск, ревизию, истечение и погашение', () => {
    reject(encode({ ...document, requestId: '0'.repeat(32) }), 'REQUEST');
    reject(encode({ ...document, releaseId: 'initial' }), 'REQUEST');
    reject(encode({ ...document, billokSha: sha }), 'REVISION');
    expect(() => validateAnalysisFile(valid, hash(valid), request, sha, now)).toThrow('REVISION');
    expect(() => validateAnalysisFile(valid, hash(valid), request, revision, request.expiresAt)).toThrow('REQUEST');
    expect(() => validateAnalysisFile(valid, hash(valid), { ...request, consumed: true }, revision, now)).toThrow(
      'REQUEST',
    );
    expect(createAnalysisRequest('initial', revision, [sha], now).requestId).not.toBe(request.requestId);
    expect(() => createAnalysisRequest('initial', revision, [sha, sha], now)).toThrow('REQUEST');
  });
  it('ограничивает размер, глубину, кодировку и длину строк', () => {
    const tooBig = Buffer.alloc(ANALYSIS_MAX_BYTES + 1);
    reject(tooBig, 'SIZE');
    reject(Buffer.from([0xff]));
    reject(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), valid]));
    reject(encode({ ...document, items: [{ ...card, evidenceRu: 'a'.repeat(6001) }] }));
    reject(encode({ ...document, items: [{ ...card, evidenceRu: 'a'.repeat(500_000) }] }));
    reject(encode({ ...document, items: [{ ...card, evidenceRu: 'a\u0000' }] }));
    reject(encode({ ...document, items: [{ ...card, evidenceRu: '\ud800' }] }));
    reject(encode({ ...document, items: [{ ...card, recommendation: '-' }] }));
    reject(Buffer.from('['.repeat(10000) + ']'.repeat(10000)));
  });
});
