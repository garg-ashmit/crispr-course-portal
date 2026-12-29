-- Up Migration

-- Attribution printed in the footer strip of the standardized PDF (name and quote chosen by the uploader). Optional.
ALTER TABLE uploads.upload_sessions
  ADD COLUMN footer_quote  text CHECK (length(footer_quote) <= 200),
  ADD COLUMN footer_author text CHECK (length(footer_author) <= 60);
ALTER TABLE uploads.uploads
  ADD COLUMN footer_quote  text CHECK (length(footer_quote) <= 200),
  ADD COLUMN footer_author text CHECK (length(footer_author) <= 60);

-- Down Migration

ALTER TABLE uploads.uploads DROP COLUMN footer_author, DROP COLUMN footer_quote;
ALTER TABLE uploads.upload_sessions DROP COLUMN footer_author, DROP COLUMN footer_quote;
