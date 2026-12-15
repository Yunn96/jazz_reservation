import { $, demo, h, message, notifyAuthChange, postJSON, query, render, setScreen, showMessage, url } from '../ui.js';

export function authScreen({ register = false, resume = false } = {}) {
  const requested = query.get('next') ?? '';
  const next = /^\/(?:me|meetups\/\d+(?:\/sold-out)?)?\/?$/.test(requested) && !requested.startsWith('//') ? requested : '/';
  const title = register ? '회원가입' : '로그인';
  setScreen('00', title);
  $('login').hidden = true;
  const field = (label, name, props, hint) => h('label', { class: 'auth-field' },
    h('span', { text: label }),
    h('input', { name, id: name, required: true, ...props }),
    hint ? h('small', { text: hint }) : '',
  );
  const submit = h('button', { type: 'submit', class: 'action', text: register ? '가입하고 계속하기' : '로그인' });
  const form = h('form', { class: 'auth-form', method: 'post', onsubmit: onSubmit },
    field('아이디', 'loginId', { autocomplete: 'username', maxlength: 24, autocapitalize: 'none', spellcheck: 'false' },
      register ? '영문, 숫자, 밑줄을 조합해 4~24자로 입력해 주세요. 대소문자는 구분하지 않아요.' : ''),
    register ? field('예약자 이름', 'name', { autocomplete: 'name', maxlength: 24 }, '예약 내역과 결제창에 표시돼요.') : '',
    field('비밀번호', 'password', { type: 'password', autocomplete: register ? 'new-password' : 'current-password', maxlength: 128 },
      register ? '15자 이상으로 입력해 주세요. 띄어쓰기도 쓸 수 있어요.' : ''),
    message(), submit,
  );
  render(h('section', { class: 'sheet auth-sheet' },
    h('span', { class: 'eyeline', text: demo ? '시연용 계정' : '모이는 저녁' }),
    h('h1', { text: title }),
    h('p', { class: 'sub', text: resume ? '이 예약을 진행한 계정으로 로그인하면 이어서 확인할 수 있어요.'
      : register ? '모임을 예약하고 내 예약에서 결제 결과를 확인하세요.' : '예약을 계속하거나 신청한 모임을 확인하세요.' }),
    form,
    !resume ? h('p', { class: 'auth-alternate' }, register ? '이미 가입하셨나요? ' : '처음 오셨나요? ',
      h('a', { href: register ? url.login(next) : url.register(next), text: register ? '로그인' : '회원가입' }))
      : h('a', { class: 'back', href: '/', text: '← 모임 둘러보기' }),
  ));

  async function onSubmit(event) {
    event.preventDefault();
    if (submit.disabled) return;
    const data = Object.fromEntries(new FormData(form));
    data.loginId = data.loginId.trim();
    submit.disabled = true;
    const result = await postJSON(register ? '/api/auth/register' : '/api/auth/login', data);
    if (result.ok) {
      notifyAuthChange();
      if (resume) return location.reload();
      return location.replace(next);
    }
    submit.disabled = false;
    const errors = {
      invalid_registration: '아이디 형식과 예약자 이름, 비밀번호 길이를 확인해 주세요.',
      login_id_taken: '이미 사용 중인 아이디예요. 다른 아이디를 입력해 주세요.',
      invalid_credentials: '아이디와 비밀번호를 확인해 주세요.',
      try_later: '잠시 후 다시 시도해 주세요. 로그인 요청이 많아요.',
    };
    showMessage(errors[result.body?.error] ?? '요청을 처리하지 못했어요. 잠시 후 다시 시도해 주세요.', 'warn');
  }
}
