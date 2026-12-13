-- A feed account Penny has never seen is created as a hidden tracking account with
-- needs_review = 1. Review then asks whether to put it on budget. Until someone decides,
-- it cannot change Ready to Assign.
ALTER TABLE accounts ADD COLUMN needs_review INTEGER NOT NULL DEFAULT 0;
