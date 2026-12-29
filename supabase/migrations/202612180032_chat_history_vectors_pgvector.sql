-- Add native pgvector(256) storage to study.chat_history_vectors so Study Chat
-- ranks active-branch history vectors inside Postgres instead of downloading up
-- to 700 raw jsonb byte arrays into Worker JavaScript on every turn.
-- Keeps the legacy "values" jsonb column nullable with a lightweight default so
-- rolling deploys and unmigrated rows transition cleanly without downtime.

alter table study.chat_history_vectors
  add column if not exists embedding extensions.vector(256);

alter table study.chat_history_vectors
  alter column "values" set default '[]'::jsonb,
  alter column "values" drop not null;

-- Pure helper to decode legacy jsonb history vectors (1024-byte little-endian
-- IEEE 754 float32 byte arrays, or 256-element float arrays) into vector(256).
create or replace function study.decode_history_vector_jsonb(raw jsonb)
returns extensions.vector(256)
language plpgsql
immutable
security invoker
set search_path = pg_catalog, extensions
as $$
declare
  arr_len integer;
  floats real[] := array_fill(0.0::real, array[256]);
  i integer;
  b0 integer;
  b1 integer;
  b2 integer;
  b3 integer;
  sign_val double precision;
  exp_bits integer;
  mant_bits integer;
  val double precision;
begin
  if raw is null or jsonb_typeof(raw) <> 'array' then
    return null;
  end if;

  arr_len := jsonb_array_length(raw);

  if arr_len = 1024 then
    for i in 0..255 loop
      b0 := (raw->>(i * 4))::integer;
      b1 := (raw->>(i * 4 + 1))::integer;
      b2 := (raw->>(i * 4 + 2))::integer;
      b3 := (raw->>(i * 4 + 3))::integer;
      if b0 is null or b1 is null or b2 is null or b3 is null
         or b0 < 0 or b0 > 255 or b1 < 0 or b1 > 255
         or b2 < 0 or b2 > 255 or b3 < 0 or b3 > 255 then
        return null;
      end if;

      sign_val := case when (b3 & 128) <> 0 then -1.0 else 1.0 end;
      exp_bits := ((b3 & 127) << 1) | ((b2 & 128) >> 7);
      mant_bits := ((b2 & 127) << 16) | (b1 << 8) | b0;

      if exp_bits = 0 then
        if mant_bits = 0 then
          floats[i + 1] := 0.0::real;
        else
          floats[i + 1] := (sign_val * (mant_bits::double precision / 8388608.0) * power(2.0::double precision, -126))::real;
        end if;
      elsif exp_bits = 255 then
        floats[i + 1] := 0.0::real;
      else
        floats[i + 1] := (sign_val * (1.0 + mant_bits::double precision / 8388608.0) * power(2.0::double precision, exp_bits - 127))::real;
      end if;
    end loop;
    return floats::extensions.vector(256);
  elsif arr_len = 256 then
    for i in 0..255 loop
      val := (raw->>i)::double precision;
      if val is null or val = 'NaN'::double precision
         or val = 'Infinity'::double precision or val = '-Infinity'::double precision then
        floats[i + 1] := 0.0::real;
      else
        floats[i + 1] := val::real;
      end if;
    end loop;
    return floats::extensions.vector(256);
  end if;

  return null;
exception
  when others then
    return null;
end
$$;

revoke all on function study.decode_history_vector_jsonb(jsonb)
  from public, anon, authenticated;
grant execute on function study.decode_history_vector_jsonb(jsonb)
  to service_role;

-- Backfill existing legacy jsonb rows into native pgvector(256) embeddings.
update study.chat_history_vectors
set embedding = study.decode_history_vector_jsonb("values")
where embedding is null
  and "values" is not null
  and jsonb_typeof("values") = 'array'
  and jsonb_array_length("values") in (256, 1024);
