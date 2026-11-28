const app = require('./app');
const port = process.env.PORT || 3000;
app.listen(port, () => console.log(`Animein API jalan di http://localhost:${port}/home`));
