-- YNAB ids so a second import updates the same groups, categories, and
-- allowlisted accounts instead of inserting them again.
-- ALTER TABLE only. These tables are parents of other rows. See migrations/README.md.

ALTER TABLE category_groups ADD COLUMN ynab_id TEXT;
ALTER TABLE categories ADD COLUMN ynab_id TEXT;
ALTER TABLE accounts ADD COLUMN ynab_id TEXT;

CREATE UNIQUE INDEX idx_category_groups_ynab ON category_groups (ynab_id) WHERE ynab_id IS NOT NULL;
CREATE UNIQUE INDEX idx_categories_ynab ON categories (ynab_id) WHERE ynab_id IS NOT NULL;
CREATE UNIQUE INDEX idx_accounts_ynab ON accounts (ynab_id) WHERE ynab_id IS NOT NULL;
