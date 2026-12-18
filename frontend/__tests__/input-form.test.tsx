import { fireEvent, render, screen } from '@testing-library/react';
import { InputForm, readInputRequest, readInputFields, readInputContent, describeInputAnswer } from '../components/input-form';

const request = {
  key: 'criteria', message: 'Уточните условия отбора', requested_schema: {
    type: 'object', properties: {
      query: { type: 'string', title: 'Условие' },
      count: { type: 'integer', title: 'Количество', minimum: 1, maximum: 10 },
      enabled: { type: 'boolean', title: 'Применить' },
      dynamics: { type: 'string', title: 'Динамика', enum: ['NO_CHANGE', 'GROWING'] },
    }, required: ['query', 'count'],
  },
};

it('reads the server form and converts entered values into the requested types', () => {
  expect(readInputRequest(request)).toEqual(request);
  expect(readInputRequest(null)).toBeNull();
  expect(readInputRequest({ key: 'bad' })).toBeNull();
  const fields = readInputFields([request]);
  const answer = readInputContent(fields, { query: '  VIP  ', count: '3', enabled: 'false', dynamics: 'NO_CHANGE' });
  expect(answer).toEqual({ content: { query: 'VIP', count: 3, enabled: false, dynamics: 'NO_CHANGE' }, invalid: [] });
  expect(describeInputAnswer(answer.content, fields)).toEqual(['Условие: VIP', 'Количество: 3', 'Применить: Нет', 'Динамика: NO_CHANGE']);
  expect(describeInputAnswer({ enabled: true, extra: 2 }, fields)).toEqual(['Применить: Да', 'extra: 2']);
});

it('rejects missing, out-of-range and unsupported values before submitting', () => {
  const fields = readInputFields([request]);
  expect(readInputContent(fields, { count: '11', enabled: 'yes', dynamics: 'UNKNOWN' }).invalid)
    .toEqual(['Условие', 'Количество', 'Применить', 'Динамика']);
  expect(readInputContent(fields, { query: 'VIP', count: '1.5' }).invalid).toEqual(['Количество']);
});

it('shows validation feedback, submits the corrected form, and lets the user cancel', () => {
  const onSubmit = jest.fn(); const onCancel = jest.fn();
  render(<InputForm requests={[request]} onSubmit={onSubmit} onCancel={onCancel} />);
  fireEvent.submit(screen.getByRole('form', { name: 'Запрос на ввод' }));
  expect(onSubmit).not.toHaveBeenCalled();
  expect(screen.getByRole('alert')).toBeVisible();
  fireEvent.change(screen.getByLabelText('Условие'), { target: { value: 'Не VIP' } });
  fireEvent.change(screen.getByLabelText('Количество'), { target: { value: '4' } });
  fireEvent.change(screen.getByLabelText('Применить'), { target: { value: 'true' } });
  fireEvent.change(screen.getByLabelText('Динамика'), { target: { value: 'NO_CHANGE' } });
  fireEvent.submit(screen.getByRole('form', { name: 'Запрос на ввод' }));
  expect(onSubmit).toHaveBeenCalledWith({ query: 'Не VIP', count: 4, enabled: true, dynamics: 'NO_CHANGE' });
  fireEvent.click(screen.getByRole('button', { name: /Отмен/ }));
  expect(onCancel).toHaveBeenCalledTimes(1);
});

it('disables actions while a response is being sent', () => {
  render(<InputForm requests={[request]} busy onSubmit={jest.fn()} onCancel={jest.fn()} />);
  screen.getAllByRole('button').forEach(button => expect(button).toBeDisabled());
});
