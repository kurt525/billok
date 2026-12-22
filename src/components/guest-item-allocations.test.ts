import { createElement, type ComponentProps } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { evaluateReceiptPartsDraft, ReceiptItemAllocations } from './guest-item-allocations';
import split from '../../messages/ru/split.json';

const people = [
  { id: 'alice', name: 'Алиса', chipLabel: 'Алиса', amount: '300,00 ₽' },
  { id: 'bob', name: 'Борис', amount: '100,00 ₽' },
  { id: 'charlie', name: 'Чарли' },
];
const counts: Record<string, number> = { alice: 3, bob: 1, charlie: 0 };
const currentCount = (person: { id: string }) => counts[person.id] ?? 0;
const canEdit = (person: { id: string }) => person.id !== 'charlie';
const base = { people, currentCount, canEdit, knownParts: 4, open: true, drafts: {} };

describe('Общий редактор частей: расчёт черновика', () => {
  it('показывает все места, в том числе нулевую часть, не создавая изменений', () => {
    const result = evaluateReceiptPartsDraft(base);
    expect(result.countDraft.map(({ value }) => value)).toEqual(['3', '1', '0']);
    expect(result.changes).toEqual([]);
    expect(result.invalid).toBe(false);
    expect(result.projectedTotal).toBe(4);
    expect(result.overOriginal).toBe(false);
  });

  it('изменяет только разрешённые части, допускает ноль и игнорирует чужой черновик', () => {
    const result = evaluateReceiptPartsDraft({ ...base, drafts: { alice: '0', bob: '3', charlie: '99' } });
    expect(result.changes).toEqual([
      { personId: 'alice', parts: 0 },
      { personId: 'bob', parts: 3 },
    ]);
    expect(result.projectedTotal).toBe(3);
    expect(result.overOriginal).toBe(false);
  });

  it('после закрытия не применяет несохранённый черновик', () => {
    const result = evaluateReceiptPartsDraft({ ...base, open: false, drafts: { alice: '8' } });
    expect(result.changes).toEqual([]);
    expect(result.countDraft.map(({ value }) => value)).toEqual(['3', '1', '0']);
    expect(result.projectedTotal).toBe(4);
  });

  it.each(['', '-1', '2.5', '10001', '9007199254740992'])('отклоняет недопустимое число %s', (value) => {
    expect(evaluateReceiptPartsDraft({ ...base, drafts: { alice: value } }).invalid).toBe(true);
  });

  it('известный предел блокирует превышение, а для неизвестного предела допускается 10000', () => {
    expect(evaluateReceiptPartsDraft({ ...base, drafts: { bob: '2' } }).overOriginal).toBe(true);
    const result = evaluateReceiptPartsDraft({ ...base, knownParts: null, drafts: { bob: '10000' } });
    expect(result.invalid).toBe(false);
    expect(result.overOriginal).toBe(false);
    expect(result.projectedTotal).toBe(10003);
  });

  it('не включает неизменившиеся числа в запрос', () => {
    expect(evaluateReceiptPartsDraft({ ...base, drafts: { alice: '3' } }).changes).toEqual([]);
  });
});

const render = (overrides: Partial<ComponentProps<typeof ReceiptItemAllocations>> = {}) => {
  const providerProps: ComponentProps<typeof IntlProvider> = {
    locale: 'ru',
    messages: { split },
    timeZone: 'Europe/Moscow',
    children: createElement(ReceiptItemAllocations, {
      itemIndex: 0,
      people,
      currentCount,
      canEdit,
      knownParts: 4,
      blocked: false,
      saving: false,
      open: false,
      onOpenChange: vi.fn(),
      onSave: vi.fn(),
      ...overrides,
    }),
  };
  return renderToStaticMarkup(createElement(IntlProvider, providerProps));
};

function control(html: string, testId: string): string {
  const match = html.match(new RegExp('<(?:input|button)\\b[^>]*data-testid="' + testId + '"[^>]*>'));
  expect(match, testId).not.toBeNull();
  return match![0];
}

describe('Общий редактор частей: обычный и групповой чек', () => {
  it('закрытый обычный чек показывает части, запрещает сброс нескольких частей и чужое назначение', () => {
    const html = render();
    expect(control(html, 'dish-person-0-0')).toMatch(/\sdisabled(?:=""|\s|>)/);
    expect(control(html, 'dish-person-0-0')).toContain('aria-pressed="true"');
    expect(control(html, 'dish-person-0-1')).not.toMatch(/\sdisabled(?:=""|\s|>)/);
    expect(control(html, 'dish-person-0-2')).toMatch(/\sdisabled(?:=""|\s|>)/);
    expect(control(html, 'dish-person-0-2')).toContain('aria-pressed="false"');
    expect(html).toContain('data-testid="dish-parts-count-0-0"');
    expect(html).not.toContain('dish-parts-count-0-2');
    expect(html).not.toContain('dish-parts-editor-0');
  });

  it('групповой чек показывает сумму только назначенного участника и все поля при открытии', () => {
    const html = render({ group: true, itemIndex: 'pizza', open: true });
    expect(html).toContain('data-testid="portions-for-pizza"');
    expect(html).toContain('300,00 ₽');
    expect(html).toContain('100,00 ₽');
    expect(html).toContain('Распределить части между участниками');
    expect(control(html, 'item-parts-pizza-alice')).toContain('value="3"');
    expect(control(html, 'item-parts-pizza-bob')).toContain('value="1"');
    expect(control(html, 'item-parts-pizza-charlie')).toContain('value="0"');
    expect(control(html, 'item-parts-pizza-charlie')).toMatch(/\sdisabled(?:=""|\s|>)/);
    expect(control(html, 'group-parts-save-pizza')).toMatch(/\sdisabled(?:=""|\s|>)/);
    expect(html).toContain('group-parts-cancel-pizza');
  });

  it('известный превышенный предел предупреждает, неизвестный предел не предупреждает', () => {
    const html = render({ open: true, knownParts: 3 });
    expect(html).toContain('Превышение исходного количества на 1 частей');
    expect(render({ open: true, knownParts: null })).not.toContain('Превышение исходного количества');
  });

  it('ожидание сохранения блокирует поля и действия назначения в обоих режимах', () => {
    const html = render({ open: true, blocked: true, saving: true, canEdit: () => true });
    expect(control(html, 'dish-person-0-1')).toMatch(/\sdisabled(?:=""|\s|>)/);
    expect(control(html, 'dish-parts-input-0-1')).toMatch(/\sdisabled(?:=""|\s|>)/);
    expect(control(html, 'dish-parts-save-0')).toMatch(/\sdisabled(?:=""|\s|>)/);
    expect(html).toContain('Сохранение…');
  });
});
