
FROM node:20-bookworm-slim

RUN apt-get update && apt-get install -y \
    python3 \
    python3-venv \
    ffmpeg \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Install Node dependencies
COPY package*.json ./
RUN npm install --omit=dev

# Install Python dependencies
COPY requirements.txt ./
RUN python3 -m venv /opt/venv
ENV PATH="/opt/venv/bin:$PATH"
RUN pip install --no-cache-dir -r requirements.txt

# Copy application files
COPY . .

ENV NODE_ENV=production
ENV PYTHON_BIN=/opt/venv/bin/python
ENV GRABBIT_TMP=/tmp/grabbit

RUN mkdir -p /tmp/grabbit

EXPOSE 9000

CMD ["npm", "start"]
