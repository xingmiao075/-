FROM python:3.12-slim

WORKDIR /app

# Copy application files (zero external Python dependencies needed)
COPY index.html styles.css game.js game_data.js run.py ./
COPY vendor/ ./vendor/

ENV PORT=8000
ENV DATA_DIR=/data
ENV PYTHONUNBUFFERED=1

RUN mkdir -p /data
VOLUME ["/data"]

EXPOSE 8000

CMD ["python", "run.py", "--host", "0.0.0.0", "--no-browser"]
