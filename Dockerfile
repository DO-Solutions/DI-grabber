FROM node:22-alpine

WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev

COPY src/ ./src/

ENV NODE_ENV=production
ENV DO_API_TOKEN=""
ENV REGION=""
ENV MODEL_SLUG=""
ENV ACCELERATOR_SLUG=""
ENV VPC_UUID=""
ENV DESIRED_COUNT="1"
ENV ACCELERATOR_SCALE="1"
ENV ACCELERATOR_TYPE="prefill_decode"
ENV ENABLE_PUBLIC_ENDPOINT="true"
ENV HUGGING_FACE_TOKEN=""
ENV CHECK_INTERVAL_SECONDS="30"
ENV WEBHOOK_URL=""
ENV NAME_PREFIX="di-grabber"

CMD ["sh", "-c", "node src/index.js --region=\"$REGION\" --model_slug=\"$MODEL_SLUG\" --accelerator_slug=\"$ACCELERATOR_SLUG\" --vpc_uuid=\"$VPC_UUID\" --desired_count=\"$DESIRED_COUNT\" --accelerator_scale=\"$ACCELERATOR_SCALE\" --accelerator_type=\"$ACCELERATOR_TYPE\" --enable_public_endpoint=\"$ENABLE_PUBLIC_ENDPOINT\" --hugging_face_token=\"$HUGGING_FACE_TOKEN\" --check_interval_seconds=\"$CHECK_INTERVAL_SECONDS\" --webhook_url=\"$WEBHOOK_URL\" --name_prefix=\"$NAME_PREFIX\""]
