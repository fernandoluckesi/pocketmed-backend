import { ApiProperty } from '@nestjs/swagger';
import {
  IsString,
  IsNotEmpty,
  IsOptional,
  IsEmail,
  IsDateString,
  IsBoolean,
  MaxLength,
  MinLength,
  Matches,
  ValidateIf,
} from 'class-validator';
import { IsBrazilianUf } from '../../common/validators/is-brazilian-uf.validator';

export class CreateClinicDto {
  // ── Dados da Clínica ──────────────────────────────────────────────────────
  @ApiProperty({ example: 'Clínica Saúde Total', description: 'Nome da clínica' })
  @IsString()
  @IsNotEmpty({ message: 'O nome da clínica é obrigatório' })
  @MaxLength(255)
  clinicName: string;

  @ApiProperty({
    example: '56770702000109',
    description: 'CNPJ da clínica (somente números, 14 dígitos)',
    required: false,
  })
  @IsOptional()
  @IsString()
  @Matches(/^\d{14}$/, {
    message: 'CNPJ deve conter exatamente 14 dígitos numéricos',
  })
  cnpj?: string;

  // ── Endereço da Clínica ───────────────────────────────────────────────────
  @ApiProperty({ example: '01001-000', description: 'CEP (formato XXXXX-XXX ou XXXXXXXX)' })
  @IsString()
  @IsNotEmpty({ message: 'CEP é obrigatório' })
  @Matches(/^\d{5}-?\d{3}$/, { message: 'CEP deve ter 8 dígitos (XXXXX-XXX ou XXXXXXXX)' })
  cep: string;

  @ApiProperty({ example: 'Praça da Sé', description: 'Logradouro' })
  @IsString()
  @IsNotEmpty({ message: 'Endereço é obrigatório' })
  @MaxLength(255)
  street: string;

  @ApiProperty({ example: '100', description: 'Número do endereço', required: false })
  @ValidateIf((o) => !o.noNumber)
  @IsString()
  @IsNotEmpty({ message: 'Número é obrigatório quando "Sem Número" não está marcado' })
  @MaxLength(20)
  number?: string;

  @ApiProperty({ example: 'Sala 101', description: 'Complemento', required: false })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  complement?: string;

  @ApiProperty({ example: 'Sé', description: 'Bairro' })
  @IsString()
  @IsNotEmpty({ message: 'Bairro é obrigatório' })
  @MaxLength(100)
  neighborhood: string;

  @ApiProperty({ example: 'São Paulo', description: 'Cidade' })
  @IsString()
  @IsNotEmpty({ message: 'Cidade é obrigatória' })
  @MaxLength(100)
  city: string;

  @ApiProperty({ example: 'SP', description: 'Estado (UF - 2 caracteres)' })
  @IsString()
  @IsNotEmpty({ message: 'Estado é obrigatório' })
  @MaxLength(2)
  state: string;

  @ApiProperty({
    example: false,
    description: 'Indica que o endereço não possui número',
    required: false,
  })
  @IsOptional()
  @IsBoolean({ message: 'noNumber deve ser um valor booleano' })
  noNumber?: boolean;

  // ── Dados do Médico Admin ─────────────────────────────────────────────────
  @ApiProperty({ example: 'Dr. Fernando Luckesi' })
  @IsString()
  @IsNotEmpty()
  name: string;

  @ApiProperty({ example: 'dr.fernando@email.com' })
  @IsEmail()
  @IsNotEmpty()
  email: string;

  @ApiProperty({ example: 'Senha@123' })
  @IsString()
  @MinLength(8, { message: 'A senha deve ter no mínimo 8 caracteres' })
  @Matches(/[A-Z]/, { message: 'A senha deve conter pelo menos uma letra maiúscula' })
  @Matches(/[a-z]/, { message: 'A senha deve conter pelo menos uma letra minúscula' })
  @Matches(/\d/, { message: 'A senha deve conter pelo menos um número' })
  @Matches(/[!@#$%^&*()_+\-=\[\]{};':"\\|,.<>\/?]/, {
    message: 'A senha deve conter pelo menos um caractere especial',
  })
  password: string;

  @ApiProperty({ example: 'Masculino' })
  @IsString()
  @IsNotEmpty()
  gender: string;

  @ApiProperty({ example: 'Cardiologia' })
  @IsString()
  @IsNotEmpty()
  specialty: string;

  @ApiProperty({ example: '42275937862' })
  @IsString()
  @IsNotEmpty()
  cpf: string;

  @ApiProperty({ example: '(11) 99248-6811' })
  @IsString()
  @IsNotEmpty()
  phone: string;

  @ApiProperty({ example: '2002-06-08' })
  @IsDateString()
  birthDate: string;

  /** @deprecated Prefer `crmNumber` + `crmUf`. Still accepted for clients
   * that haven't migrated (see `common/crm.util.ts`). */
  @ApiProperty({
    example: '198850/SP',
    required: false,
    description: 'Formato legado. Prefira crmNumber + crmUf.',
  })
  @IsString()
  @IsOptional()
  crm?: string;

  @ApiProperty({ example: '198850', required: false })
  @IsString()
  @IsOptional()
  @Matches(/^\d{1,15}$/, { message: 'crmNumber deve conter apenas dígitos' })
  crmNumber?: string;

  @ApiProperty({ example: 'SP', required: false })
  @IsString()
  @IsOptional()
  @IsBrazilianUf()
  crmUf?: string;

  @ApiProperty({ example: '12345', required: false })
  @IsString()
  @IsOptional()
  rqe?: string;

  @ApiProperty({ type: 'string', format: 'binary', required: false })
  @IsOptional()
  profileImage?: any;

  @ApiProperty({
    required: false,
    description:
      'Deprecated and ignored: CAPTCHA was removed from signup. Still accepted so older app/web builds that send it are not rejected by forbidNonWhitelisted.',
  })
  @IsOptional()
  @IsString()
  captchaToken?: string;
}
