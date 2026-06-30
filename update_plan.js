const API_URL = 'http://87.120.165.229/mbilling/api';
const API_KEY = 'Vnshh2n9HqP6QO8q2B1a';
const API_SECRET = 'n9z0UvS2Tf1r5n3a';

async function updatePlan() {
  const result = await fetch(`${API_URL}/user/save`, {
    method: 'POST',
    headers: {
      'API_KEY': API_KEY,
      'API_SECRET': API_SECRET,
      'Content-Type': 'application/x-www-form-urlencoded'
    },
    body: new URLSearchParams({ id: 57, id_plan: 3 }).toString()
  });
  const data = await result.json();
  console.log(data);
}

updatePlan();
