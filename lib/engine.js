// Tiny event bus: every Modal / ClickHouse step announces itself so the page can light up the "engine room".
const { EventEmitter } = require('events');
module.exports = new EventEmitter();
