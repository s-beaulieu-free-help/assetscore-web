-- Stage X5.5: equal-filed collision protection for sec_statement_facts.
-- Replaces keep_newer_sec_fact so equal filed (or missing incoming filed) cannot
-- silently overwrite a valid existing row. Newer filed still replaces older.
-- Interface and trigger name unchanged. Not applied by this file's presence alone.

create or replace function public.keep_newer_sec_fact()
returns trigger
language plpgsql
as $$
begin
  -- Never replace a valid non-null value with null.
  if new.value is null and old.value is not null and old.validation_status = 'valid' then
    return old;
  end if;

  if old.validation_status = 'valid' then
    -- Missing/invalid incoming filing date: fail closed; keep valid existing data.
    if new.filed is null then
      return old;
    end if;
    -- Older or equal filed: preserve existing (identical retries are no-ops;
    -- conflicting equal-filed payloads require separate authorized resolution).
    if old.filed is not null and old.filed >= new.filed then
      return old;
    end if;
  end if;

  return new;
end;
$$;
