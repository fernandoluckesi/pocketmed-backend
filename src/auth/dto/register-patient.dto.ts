import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsEmail,
  IsString,
  IsNotEmpty,
  MinLength,
  MaxLength,
  IsDateString,
  IsBoolean,
  IsOptional,
  Matches,
} from 'class-validator';
import { Transform } from 'class-transformer';
import { IsCpf } from '../../common/validators/is-cpf.validator';

export class RegisterPatientDto {
  @ApiProperty({ example: 'Fernando Luckesi' })
  @IsString()
  @IsNotEmpty()
  name: string;

  @ApiProperty({ example: 'fernando.luckesi87' })
  // Usernames are case-insensitive identities: always store them lowercase
  // (iOS capitalises the first letter, which would otherwise create
  // "Fernando" and "fernando" as different-looking handles).
  @Transform(({ value }) => (typeof value === 'string' ? value.trim().toLowerCase() : value))
  @IsString()
  @IsNotEmpty({ message: 'O nome de usuário é obrigatório' })
  @MaxLength(30, { message: 'Nome de usuário muito longo' })
  @Matches(/^[A-Za-z0-9_.]+$/, {
    message: 'O nome de usuário só pode conter letras, números, sublinhados e pontos',
  })
  username: string;

  @ApiProperty({ example: 'fernando.luckesi@email.com' })
  @IsEmail()
  @IsNotEmpty()
  email: string;

  @ApiProperty({ example: 'Masculino' })
  @IsString()
  @IsNotEmpty()
  gender: string;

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

  // Required at signup. Accepts masked "(11) 99999-1234" or raw digits; must
  // contain a valid Brazilian 10- (landline) or 11-digit (mobile) number once
  // non-digits are stripped.
  @ApiProperty({ example: '(11) 99999-1234' })
  @IsString()
  @IsNotEmpty({ message: 'O número de celular é obrigatório' })
  @Matches(/^\D*(\d\D*){10,11}$/, { message: 'Número de celular inválido' })
  phone: string;

  @ApiProperty({ example: '1950-09-25' })
  @IsDateString()
  birthDate: string;

  // Optional at signup: patients can complete their CPF later in the profile.
  // Accepts masked or unmasked; validated by check digits.
  @ApiProperty({ example: '390.533.447-05', required: false })
  @IsOptional()
  @IsCpf()
  cpf?: string;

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

  // Aceite dos Termos/Política. Registrado com data e versão para que o
  // consentimento seja comprovável depois (LGPD art. 11 — dado de saúde
  // exige consentimento específico e destacado). Opcional no DTO para não
  // quebrar clientes antigos; quando ausente, nada é gravado e o registro
  // fica NULL (= "aceitou antes de passarmos a registrar").
  @ApiPropertyOptional({ example: true })
  @IsOptional()
  // `@Transform` é necessário: quando o cadastro inclui foto de perfil, o
  // payload vai como multipart/form-data e todo valor chega como string —
  // `acceptedTerms` viraria "true" e o `@IsBoolean()` rejeitaria com 400,
  // quebrando justamente o cadastro COM foto. O `transform: true` do
  // ValidationPipe global não converte string→boolean por conta própria.
  @Transform(({ value }) => {
    if (typeof value === 'boolean') return value;
    if (value === 'true') return true;
    if (value === 'false') return false;
    return value;
  })
  @IsBoolean()
  acceptedTerms?: boolean;
}
