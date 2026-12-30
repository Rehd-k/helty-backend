import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CreateWardDto } from './create-ward.dto';
import { UpdateWardDto } from './update-ward.dto';

describe('CreateWardDto', () => {
  const types = [
    'GENERAL',
    'ICU',
    'ISOLATION',
    'PRIVATE',
    'MATERNITY',
    'PAEDIATRIC',
    'SURGICAL',
  ];

  it.each(types)('accepts %s on create and update', async (type) => {
    const create = plainToInstance(CreateWardDto, {
      name: 'Ward A',
      capacity: 10,
      type,
    });
    expect(await validate(create)).toHaveLength(0);
    const update = plainToInstance(UpdateWardDto, { type });
    expect(await validate(update)).toHaveLength(0);
  });

  it('rejects an unknown type', async () => {
    const dto = plainToInstance(CreateWardDto, {
      name: 'Ward A',
      capacity: 10,
      type: 'UNKNOWN',
    });
    expect(await validate(dto)).toHaveLength(1);
  });
});
