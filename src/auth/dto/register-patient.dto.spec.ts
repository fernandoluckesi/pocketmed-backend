import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { RegisterPatientDto } from './register-patient.dto';

describe('RegisterPatientDto username', () => {
  const toDto = (username: unknown) => plainToInstance(RegisterPatientDto, { username });

  it('lowercases and trims the username (iOS capitalises the first letter)', () => {
    expect(toDto('  Fernando.Luckesi ').username).toBe('fernando.luckesi');
  });

  it('still rejects invalid characters after normalising', async () => {
    const errors = await validate(toDto('Fer nando!'));
    expect(errors.some((e) => e.property === 'username')).toBe(true);
  });

  it('leaves non-string values for the validators to reject', () => {
    expect(toDto(123).username).toBe(123);
  });
});
