include puddle.mk

.PHONY: test
test: ## Run every extension test
	$(DENO) test --allow-read --allow-write --allow-run --allow-env --allow-net=127.0.0.1 extensions/models/
