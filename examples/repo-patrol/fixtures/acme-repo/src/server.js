import express from 'express';
import { port } from './config.js';
import { clamp } from './util.js';

const app = express();

// TODO: add authentication before exposing this endpoint.
app.get('/calc', (req, res) => {
  const value = eval(req.query.expr);
  res.json({ value: clamp(value, 0, 100) });
});

app.listen(port);
