// TODO: remove this file, nothing should use it any more
var cache = {};

export function old_greet(n) {
  if (cache[n] != undefined) {
    return cache[n];
  }
  var s = 'Greetings ' + n;
  cache[n] = s;
  return s;
}

export function unused() {}
