import { Type } from 'class-transformer';
import {
  IsArray,
  IsIn,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class ConversationTurnDto {
  @IsIn(['user', 'assistant'])
  role!: 'user' | 'assistant';

  @IsString()
  @MaxLength(2000)
  content!: string;
}

export class AskAiDto {
  @ApiProperty({
    minLength: 3,
    maxLength: 1200,
    example: 'Ninawezaje kupata msaada?',
  })
  @IsString()
  @MinLength(3)
  @MaxLength(1200)
  question!: string;

  @ApiPropertyOptional({ enum: ['sw', 'en'], example: 'sw' })
  @IsOptional()
  @IsIn(['sw', 'en'])
  language?: 'sw' | 'en';

  @ApiPropertyOptional({
    enum: ['MAINLAND_TANZANIA', 'ZANZIBAR'],
    example: 'MAINLAND_TANZANIA',
    description:
      'Where the user is asking about. Required by policy before jurisdiction-sensitive legal/rights answers.',
  })
  @IsOptional()
  @IsIn(['MAINLAND_TANZANIA', 'ZANZIBAR'])
  jurisdiction?: 'MAINLAND_TANZANIA' | 'ZANZIBAR';

  @ApiPropertyOptional({
    enum: ['UNDER_18', 'AGE_18_35', 'AGE_35_45', 'AGE_45_PLUS'],
    example: 'AGE_18_35',
    description:
      'Age group of the woman/girl asking. Used to tailor rights guidance by age group.',
  })
  @IsOptional()
  @IsIn(['UNDER_18', 'AGE_18_35', 'AGE_35_45', 'AGE_45_PLUS'])
  ageGroup?: 'UNDER_18' | 'AGE_18_35' | 'AGE_35_45' | 'AGE_45_PLUS';

  @ApiPropertyOptional({
    type: [ConversationTurnDto],
    description: 'Previous conversation turns used to resolve follow-up questions.',
  })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ConversationTurnDto)
  context?: ConversationTurnDto[];
}
