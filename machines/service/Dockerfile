FROM python:3.13-slim
WORKDIR /app
RUN pip install --no-cache-dir mcp==2.3.0
COPY relay_machines ./relay_machines
ENV RELAY_MACHINES_DB=/data/devices.json
CMD ["python", "-m", "relay_machines"]
