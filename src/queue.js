// Returns a function that runs async operations one at a time, in call order. A
// failed operation rejects for its caller and does not block later ones.
export function createQueue() {
  let pending = Promise.resolve();

  return (operation) => {
    const result = pending.then(operation);
    pending = result.catch(() => {});
    return result;
  };
}
