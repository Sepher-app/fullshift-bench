FROM node:22-bookworm-slim
COPY runner/gate.mjs runner/cost-meter.mjs runner/meter-usage.mjs runner/host-lists.mjs runner/process.mjs runner/prices.json /fullshift/runner/
CMD ["node","/fullshift/runner/gate.mjs"]
