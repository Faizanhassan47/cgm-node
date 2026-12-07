'use strict';

const homeService = require('../services/home.service');

async function dashboard(req, res) {
  res.json(await homeService.dashboard(req.user.sub, req.query || {}));
}

module.exports = { dashboard };
