REGION := us-east-1
STACK := newsbot-admin
TABLE := NewsbotState
FUNCTION := AdminAgentFunction
ADMIN_TOKEN_PARAM := /newsbot/admin-bot-token
SEED_DIR := seed
PROFILE ?=
AWS := aws $(if $(PROFILE),--profile $(PROFILE),)

# Deploy needs these; export them or pass on the command line:
#   make deploy ADMIN_CHAT_IDS=123456789 ADMIN_WEBHOOK_SECRET=...
ADMIN_CHAT_IDS ?=
ADMIN_WEBHOOK_SECRET ?=
DB_VPC_ID ?=
DB_SUBNET_IDS ?=
RDS_CLUSTER_ARN ?=
RDS_SECRET_ARN ?=
RDS_DATABASE ?=

.PHONY: help login whoami typecheck build deploy deploy-reset migrate logs invoke smoke set-token secrets webhook-url set-webhook delete-webhook seed

help:
	@grep -E '^[a-zA-Z_-]+:.*?## .*$$' $(MAKEFILE_LIST) | awk 'BEGIN {FS = ":.*?## "}; {printf "  %-14s %s\n", $$1, $$2}'

login: ## SSO login (only needed if you switch to an SSO profile): make login PROFILE=name
	@test -n "$(PROFILE)" || (echo "PROFILE is required"; exit 1)
	aws sso login --profile $(PROFILE)

whoami: ## Check which AWS identity/region the CLI uses
	$(AWS) sts get-caller-identity --region $(REGION)

typecheck: ## npx tsc --noEmit
	npx tsc --noEmit

build: typecheck ## sam build
	$(if $(PROFILE),AWS_PROFILE=$(PROFILE) AWS_SDK_LOAD_CONFIG=1 ,)sam build

deploy: build ## Deploy the admin agent stack (needs ADMIN_CHAT_IDS, ADMIN_WEBHOOK_SECRET)
	@test -n "$(ADMIN_CHAT_IDS)" || (echo "ADMIN_CHAT_IDS is required"; exit 1)
	@test -n "$(ADMIN_WEBHOOK_SECRET)" || (echo "ADMIN_WEBHOOK_SECRET is required"; exit 1)
	$(if $(PROFILE),AWS_PROFILE=$(PROFILE) AWS_SDK_LOAD_CONFIG=1 ,)sam deploy \
		--stack-name $(STACK) \
		--region $(REGION) \
		--capabilities CAPABILITY_IAM \
		--resolve-s3 \
		--parameter-overrides \
			AdminChatIds=$(ADMIN_CHAT_IDS) \
			AdminWebhookSecret=$(ADMIN_WEBHOOK_SECRET) \
			$(if $(DB_VPC_ID),DbVpcId=$(DB_VPC_ID)) \
			$(if $(DB_SUBNET_IDS),DbSubnetIds=$(DB_SUBNET_IDS)) \
			$(if $(RDS_CLUSTER_ARN),RdsClusterArn=$(RDS_CLUSTER_ARN)) \
			$(if $(RDS_SECRET_ARN),RdsSecretArn=$(RDS_SECRET_ARN)) \
			$(if $(RDS_DATABASE),RdsDatabase=$(RDS_DATABASE)) \
			$(if $(CREATE_DATABASE),CreateDatabase=$(CREATE_DATABASE)) \
			$(if $(POSTER_SCHEDULE),PosterSchedule=$(POSTER_SCHEDULE)) \
			$(if $(SCORE_SCHEDULE),ScoreSchedule=$(SCORE_SCHEDULE)) \
			$(if $(FETCH_SCHEDULE),FetchSchedule=$(FETCH_SCHEDULE))
	@$(MAKE) --no-print-directory migrate $(if $(PROFILE),PROFILE=$(PROFILE))

migrate: ## Apply pgvector schema migration to the stack database
	@CLUSTER=$$($(AWS) cloudformation describe-stacks --stack-name $(STACK) --region $(REGION) --query "Stacks[0].Outputs[?OutputKey=='ClusterArn'].OutputValue" --output text) && \
	SECRET=$$($(AWS) cloudformation describe-stacks --stack-name $(STACK) --region $(REGION) --query "Stacks[0].Outputs[?OutputKey=='SecretArn'].OutputValue" --output text) && \
	RDS_CLUSTER_ARN="$$CLUSTER" RDS_SECRET_ARN="$$SECRET" RDS_DATABASE=newsbot AWS_REGION=$(REGION) \
		$(if $(PROFILE),AWS_PROFILE=$(PROFILE) ,) npx tsx src/cli/migrate.ts

deploy-reset: ## Delete the stack and deploy again
	$(if $(PROFILE),AWS_PROFILE=$(PROFILE) AWS_SDK_LOAD_CONFIG=1 ,)sam delete --stack-name $(STACK) --region $(REGION)
	$(MAKE) deploy

logs: ## Tail the Lambda logs
	$(if $(PROFILE),AWS_PROFILE=$(PROFILE) AWS_SDK_LOAD_CONFIG=1 ,)sam logs --stack-name $(STACK) --region $(REGION) -n $(FUNCTION) --tail

invoke: ## Invoke the Lambda once with a test event
	$(if $(PROFILE),AWS_PROFILE=$(PROFILE) AWS_SDK_LOAD_CONFIG=1 ,)sam remote invoke $(FUNCTION) --stack-name $(STACK) --region $(REGION) \
		--event '{"body":"{}","headers":{"x-telegram-bot-api-secret-token":"$(ADMIN_WEBHOOK_SECRET)"}}'

smoke: ## Local agent run: make smoke Q="Show 3 draft articles"
	TELEGRAM_CHANNEL_ID=@acta_world_news \
	ADMIN_WEBHOOK_SECRET=x \
	ADMIN_CHAT_IDS=1 \
	AWS_REGION=$(REGION) \
	npm run admin -- "$(Q)"

set-token: ## Store the admin bot token: make set-token ADMIN_BOT_TOKEN=123:abc
	@test -n "$(ADMIN_BOT_TOKEN)" || (echo "ADMIN_BOT_TOKEN is required"; exit 1)
	$(AWS) ssm put-parameter \
		--name $(ADMIN_TOKEN_PARAM) \
		--value "$(ADMIN_BOT_TOKEN)" \
		--type SecureString \
		--overwrite \
		--region $(REGION)

webhook-url: ## Print the deployed webhook URL
	$(AWS) cloudformation describe-stacks \
		--stack-name $(STACK) \
		--region $(REGION) \
		--query "Stacks[0].Outputs[?OutputKey=='WebhookUrl'].OutputValue" \
		--output text

set-webhook: ## Point Telegram at the deployed webhook: make set-webhook ADMIN_BOT_TOKEN=123:abc ADMIN_WEBHOOK_SECRET=...
	@test -n "$(ADMIN_BOT_TOKEN)" || (echo "ADMIN_BOT_TOKEN is required"; exit 1)
	@test -n "$(ADMIN_WEBHOOK_SECRET)" || (echo "ADMIN_WEBHOOK_SECRET is required"; exit 1)
	curl -fsS "https://api.telegram.org/bot$(ADMIN_BOT_TOKEN)/setWebhook" \
		-d "url=$$(make -s webhook-url)" \
		-d "secret_token=$(ADMIN_WEBHOOK_SECRET)" \
		-d 'allowed_updates=["message","callback_query"]'

delete-webhook: ## Remove the Telegram webhook: make delete-webhook ADMIN_BOT_TOKEN=123:abc
	@test -n "$(ADMIN_BOT_TOKEN)" || (echo "ADMIN_BOT_TOKEN is required"; exit 1)
	curl -fsS "https://api.telegram.org/bot$(ADMIN_BOT_TOKEN)/deleteWebhook"

seed: ## Seed the channel state rows
	$(AWS) dynamodb put-item --table-name $(TABLE) --item file://$(SEED_DIR)/actaworld.json --region $(REGION)
	$(AWS) dynamodb put-item --table-name $(TABLE) --item file://$(SEED_DIR)/actaworldrussian.json --region $(REGION)
