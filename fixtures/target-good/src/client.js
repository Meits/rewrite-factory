const nav = () => document.querySelector('nav');
const toggle = () => nav().classList.toggle('open');
document.querySelector('.menu-btn').addEventListener('click', toggle);
